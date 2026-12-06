import type { ReactNode } from 'react';
import { Button } from '../Button';
import type { WorkNode } from '../../../src/shared/contracts/dashboard';
import type { JobView } from '../../../src/shared/contracts/jobView';
import { Icon, RelayMark, elapsed, useNow } from '../ui';

/**
 * The job at a glance, under the chat's title: each go at a task and each run of the tests, in the
 * order they happened. A step opens that agent's chat beside this one; the tests open the job.
 */
export function JobStrip({ view, tries, onPick, chosen, extra }: { view: JobView; tries: string; onPick(node: JobView['nodes'][number]): void; /** The step whose chat (or the job) is being shown. */ chosen?(node: JobView['nodes'][number]): boolean; extra?: ReactNode }) {
  const steps = view.nodes;
  const last = Math.max(1, ...steps.map((node) => node.attempt));
  return (
    <div className="job-strip" role="group" aria-label="The job at a glance">
      {steps.map((node, index) => {
        const before = steps[index - 1];
        // (a later try: the line carries on to the right like any other step, and says on hover that it was sent back)
        const back = !!before && node.attempt > before.attempt;
        return (
          <span key={node.id} className="job-step-wrap">
            {index ? <span className="job-join codicon codicon-arrow-right" aria-hidden="true" title={back ? 'Sent back for another try' : undefined} /> : null}
            <button type="button" aria-pressed={chosen?.(node) ?? undefined} className={`job-step${node.attempt < last && node.kind !== 'lead' ? ' was' : ''}${chosen?.(node) ? ' chosen' : ''}`} title={`${node.agent}: ${node.word}${node.attempt > 1 ? ` (try ${node.attempt})` : ''}`} onClick={() => onPick(node)}>
              {node.kind === 'lead' ? <span className="tl-mark say" aria-hidden="true" /> : <span className={`tl-mark st-${node.tone}`} aria-hidden="true" />}
              {node.agent}
            </button>
          </span>
        );
      })}
      {tries ? <span className="job-tries">{tries}</span> : null}
      {extra ? (
        <>
          <span className="spacer" />
          {extra}
        </>
      ) : null}
    </div>
  );
}

/**
 * Pinned above the message box: who is working and for how long, or a helper that waits for the user. A question
 * the agent asks is not here: it is the last thing in its reply, in the chat itself, with its answers.
 */
export function NowStrip({ agent, busy, working, needing, tries, onOpen, onStop, onRedirect, onStopSelf, now: fixed }: { agent: string; busy: boolean; working: WorkNode[]; needing: WorkNode[]; tries: string; onOpen(sessionId: string): void; onStop(sessionId: string): void; /** Into the message box, to give this chat's agent a new direction now. */ onRedirect?(): void; onStopSelf?(): void; now?: number }) {
  const live = useNow(fixed === undefined && working.length > 0);
  const now = fixed ?? live;
  if (needing.length) {
    const first = needing[0];
    return (
      <div className="now-strip ask" role="status">
        <span className="now-text">
          <b>{first.agent}</b> is waiting for you{first.activity.startsWith('Waiting for you: ') ? `: ${first.activity.slice('Waiting for you: '.length)}` : ''}
        </span>
        <span className="spacer" />
        <Button onClick={() => onOpen(first.sessionId)}>
          Open {first.agent}'s chat
        </Button>
      </div>
    );
  }
  if (busy) {
    return (
      <div className="now-strip" role="status">
        <RelayMark />
        <span className="now-text">
          <b>{agent}</b> is working
        </span>
        {onRedirect || onStopSelf ? <span className="spacer" /> : null}
        {onRedirect ? (
          <Button title="Write what it should do instead; Interrupt gives it to it now" onClick={onRedirect}>
            <Icon name="debug-step-over" /> Redirect
          </Button>
        ) : null}
        {onStopSelf ? (
          <Button onClick={onStopSelf}>
            <Icon name="debug-stop" /> Stop
          </Button>
        ) : null}
      </div>
    );
  }
  if (working.length) {
    const first = working[0];
    return (
      <div className="now-strip" role="status">
        <RelayMark />
        <span className="now-text">
          <b>{working.map((node) => node.agent).join(' and ')}</b> {working.length === 1 ? 'is' : 'are'} working
        </span>
        <span className="hint">{[tries, first.since !== null && now ? elapsed(first.since, now) : '', working.length === 1 ? first.activity : ''].filter(Boolean).join(' · ')}</span>
        <span className="spacer" />
        <Button onClick={() => onOpen(first.sessionId)}>
          Open {first.agent}'s chat
        </Button>
        <Button onClick={() => onStop(first.sessionId)}>
          Stop
        </Button>
      </div>
    );
  }
  return null;
}
