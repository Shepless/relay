import { useState, type ReactNode } from 'react';
import type { Failure } from '../../../../src/shared/contracts/slices';
import { Button } from '../../Button';
import { Hint } from '../../kit';
import { Markdown } from '../../Markdown';

/**
 * A failure, for a slice or a milestone: never a line and a Retry alone. What failed, what Relay had an agent try
 * first (in the agent's words, the cause first), the output folded away, and buttons that name what they do: the
 * one thing only the owner can do when it is theirs to settle, otherwise "Fix it with Lead" and "Try again" with
 * what trying again runs.
 */
export function FailureCard({ reason, failure, children, onAgain, onFix, onSettle, onCommit, onReplan, onStop, onDrop, onPutBack, more }: { /** Takes the slice out of the roadmap, after asking once: offered where its pull request was closed. */ onDrop?(): void; /** Its builder did not build it, on purpose: back to Planned. */ onPutBack?(): void; reason: string; failure: Failure | null | undefined; /** What else there is to say, under the reason. */ children?: ReactNode; onAgain(): void; onFix?(): void; onSettle?(action: 'switch' | 'allow'): void; /** "Commit first": the milestone page's "Commit and carry on". */ onCommit?: { label: string; title: string; run(): void }; /** Its check and its builder could not settle it: Lead re-plans it, or it is stopped (D.2). */ onReplan?(): void; onStop?(): void; /** Other buttons, after its own. */ more?: ReactNode }) {
  const owner = failure?.owner ?? null;
  const yours = owner === 'commit' && onCommit;
  // (after two rounds of checking: the owner's choice between a new plan and stopping, never a reading of the code)
  const settle = owner === 'settle';
  const tried = settle ? (failure?.sides ?? []).flatMap((side) => [{ agent: `${side.reviewer} still wants`, said: side.wants }, ...(side.says ? [{ agent: `${side.builder} says`, said: side.says }] : [])]) : (failure?.tried ?? []);
  return (
    <section className={`k-box${yours ? '' : settle ? ' k-box-needs' : ' k-box-bad'} rl-failure`}>
      <div className="k-line">
        <span className={`k-chip k-chip-accent ${yours || settle ? 'k-chip-needs' : 'k-chip-bad'}`}>{yours ? 'Commit first' : settle ? 'Needs you' : 'Failed'}</span>
        {settle ? <span className="k-hint">after 2 rounds of checking</span> : null}
      </div>
      <h3>{sentence(reason)}</h3>
      {children}
      {tried.length ? (
        <div className="rl-tried">
          <div className="k-label">
            <span>{settle ? 'Where they stand' : 'What Relay tried first'}</span>
          </div>
          {tried.map((tried, index) => (
            <div key={index} className="rl-tried-row">
              <b>{tried.agent}</b>
              <Markdown text={tried.said} />
            </div>
          ))}
        </div>
      ) : null}
      {failure?.output ? (
        <details className="k-fold">
          <summary>
            <b>The output</b>
            <span className="rl-muted">the end of what failed</span>
          </summary>
          <pre className="rl-out">{failure.output}</pre>
        </details>
      ) : null}
      <div className="k-line">
        {settle ? (
          <>
            <Button variant="primary" title="Lead gets the slice, the findings and both sides, rewrites its plan as a new revision, and the slice is built again from there" onClick={onReplan}>
              Let Lead re-plan the slice
            </Button>
            <Button title="Marks it stopped; its copy is kept until you delete the slice" onClick={onStop}>
              Stop the slice
            </Button>
          </>
        ) : owner === 'switch' && onSettle && failure?.branch ? (
          <Button variant="primary" title={`Switches your project to ${failure.branch}, then merges it again`} onClick={() => onSettle('switch')}>
            Switch back to {failure.branch}
          </Button>
        ) : yours ? (
          <Button variant="primary" title={onCommit.title} onClick={onCommit.run}>
            {onCommit.label}
          </Button>
        ) : owner === 'allow' && onSettle ? (
          <Button variant="primary" title="Allows Relay to run this project's tests from now on, then tries again" onClick={() => onSettle('allow')}>
            Allow the tests and try again
          </Button>
        ) : owner === 'replan' ? (
          <Button variant="primary" title={failure?.again} onClick={onAgain}>
            Build it again from a new plan
          </Button>
        ) : owner === 'declined' ? (
          <>
            {onPutBack ? <Button variant="primary" title="Stops its job and removes its copy: it waits, unbuilt, to be built from its plan" onClick={onPutBack}>Put it back to Planned</Button> : null}
            <Button variant={onPutBack ? 'secondary' : 'primary'} title={failure?.again} onClick={onAgain}>
              Build it again
            </Button>
          </>
        ) : owner === 'rebuild' || owner === 'closed' ? (
          <>
            <Button variant="primary" onClick={onAgain}>
              Build it again
            </Button>
            {owner === 'closed' && onDrop ? <Button onClick={onDrop}>Drop the slice</Button> : null}
          </>
        ) : onFix ? (
          <Button variant="primary" title="Opens a chat with Lead that already has what failed, the output and what was tried. When Lead has finished, it is tried again by itself" onClick={onFix}>
            Fix it with Lead
          </Button>
        ) : null}
        {owner !== 'rebuild' && owner !== 'closed' && owner !== 'replan' && owner !== 'declined' && !settle ? (
          <Button variant={owner || onFix ? 'secondary' : 'primary'} title={failure?.again} onClick={onAgain}>
            Try again
          </Button>
        ) : null}
        {more}
      </div>
      {failure?.again && owner !== 'rebuild' && owner !== 'closed' && owner !== 'replan' && owner !== 'declined' ? <p className="rl-muted">{failure.again}</p> : null}
    </section>
  );
}

/**
 * The owner's own review of an outcome, for a slice or a milestone: what is asked of them, then Approve, or
 * "Ask for changes" with their own words. They judge what it does from the evidence; nobody asks them to read code.
 */
/**
 * The owner's own words on what should change, then Send (the review card's Ask for changes, and a done slice's
 * Request changes): nothing is sent while the box is empty, and Cancel closes it.
 */
export function WordsBox({ send, hint, onSend, onCancel }: { /** Its button's words. */ send: string; /** One line on what sending does. */ hint?: string; onSend(text: string): void; onCancel(): void }) {
  const [text, setText] = useState('');
  return (
    <>
      <textarea className="rl-review-text" aria-label="What should change" placeholder="What should change? Say it in your own words." rows={4} value={text} autoFocus onChange={(event) => setText(event.target.value)} />
      {hint ? <Hint>{hint}</Hint> : null}
      <div className="k-line">
        <Button variant="primary" disabled={!text.trim()} onClick={() => onSend(text.trim())}>
          {send}
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </>
  );
}

const sentence = (text: string) => (text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}` : '');
