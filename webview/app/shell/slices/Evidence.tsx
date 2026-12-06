import { useState } from 'react';
import type { ActivityEntry } from '../../../../src/shared/contracts/slices';
import { Chevron } from '../../kit/Panel';
import { agoOf, checksOf, type SliceEntry } from '../model';
import type { SliceActions } from '../Slices';
import { Dot } from './SliceList';

/** Evidence: each check the plan lists, how it stands, and what shows it. */
export function EvidenceTab({ entry, act, now }: { entry: SliceEntry; act: SliceActions; now: number }) {
  if (!entry.slice.hasSpec) {
    return <p className="rl-muted">Its plan is not written yet, so it has no checks.</p>;
  }
  // (each check once: what it asks, how it stands, and what shows it)
  return <Checks entry={entry} act={act} now={now} />;
}

/** A sentence with the code in it set as code: what agents write between backticks. */
export function Inline({ text }: { text: string }) {
  const parts = text.split('`');
  // (an odd backtick left open is left as written)
  if (parts.length < 3 || parts.length % 2 === 0) {
    return <>{text}</>;
  }
  return <>{parts.map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part))}</>;
}

type Evidence = NonNullable<SliceEntry['slice']['evidence']>[number];

/** How one check stands, from its ruling and from what was recorded for it on the code as it is now. */
export function checkStanding(status: 'met' | 'not-met' | 'unknown' | null | undefined, evidence: Evidence[]): { word: string; tone: 'done' | 'bad' | 'work' | 'quiet' } {
  if (status === 'met') {
    return { word: 'Met', tone: 'done' };
  }
  if (status === 'not-met') {
    return { word: 'Not met', tone: 'bad' };
  }
  const now = evidence.filter((item) => item.current);
  if (now.some((item) => item.result === 'failed')) {
    return { word: 'Shown not to hold', tone: 'bad' };
  }
  // (what its builder showed is not a ruling: it is met when the code review says so)
  if (now.some((item) => item.result === 'passed')) {
    // (ruled on, and no reviewer could check it: it stays as its builder showed it)
    return status === 'unknown' ? { word: 'Shown by its builder · no reviewer checked it', tone: 'work' } : { word: 'Shown · waits for code review', tone: 'work' };
  }
  return status === 'unknown' ? { word: 'No reviewer checked it', tone: 'quiet' } : { word: 'Nothing shown yet', tone: 'quiet' };
}

/**
 * How one acceptance check of a slice stands: THE one rule for the slice's page, its drawer and its card in a chat.
 * A slice of the pipeline's (`record.core`) is reviewed as a whole, so each check stands as its check does
 * (`reviewOf` in src/runtime/core/sliceLog.ts): "Checked in code review" once the round its code came from was
 * approved (with who approved it), "Being checked" while it is, "Not met" while a reviewer's finding names it (its
 * id, or "check N"), else "Not checked yet". It is never shown under way once merged. Any other slice: its own ruling
 * and evidence (`checkStanding`).
 */
export function checkStandingOf(slice: SliceEntry['slice'], check: { id: string; status?: 'met' | 'not-met' | 'unknown' | null }, index: number, evidence: Evidence[]): { word: string; tone: 'done' | 'bad' | 'work' | 'quiet'; by?: string } {
  const review = slice.record?.core?.review;
  if (!review) {
    return checkStanding(check.status, evidence);
  }
  if (review.stage === 'approved') {
    return { word: 'Checked in code review', tone: 'done', ...(review.by.length ? { by: `Approved by ${review.by.join(', ')}, in code review` } : {}) };
  }
  if (review.stage === 'unreviewed') {
    return { word: 'Not reviewed', tone: 'quiet' };
  }
  const id = check.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = new RegExp(`(^|[^\\w-])${id}($|[^\\w-])|\\bcheck ${index + 1}\\b|#${index + 1}\\b`, 'i');
  if (review.findings.some((finding) => named.test(finding))) {
    return { word: 'Not met', tone: 'bad' };
  }
  return review.stage === 'checking' ? { word: 'Being checked', tone: 'work' } : { word: 'Not checked yet', tone: 'quiet' };
}

/**
 * Whether there is anything to say yet of how a slice's checks stand, and their count as one line: "N of M checked"
 * for a slice of the pipeline's, "N of M met" for any other, counted from `checkStandingOf` (a check counts once it is
 * done). The one reading for its Evidence heading, its drawer and its card in a chat.
 */
export function checksCounted(slice: SliceEntry['slice'], standings: readonly { tone: string }[]): { built: boolean; text: string; all: boolean } {
  const core = slice.record?.core;
  // (before anything is built there is nothing to say of how a check stands; a slice of the pipeline's, from the moment it is building)
  const built = core ? core.state !== 'planned' : (slice.evidence ?? []).length > 0 || checksOf(slice).ruled;
  const met = standings.filter((standing) => standing.tone === 'done').length;
  return { built, text: built ? `${met} of ${standings.length} ${core ? 'checked' : 'met'}` : 'not built yet', all: built && met === standings.length };
}

/** One thing recorded for a check, as a line: who, what it showed, the files to open, when. */
function EvidenceLine({ item, act, now }: { item: Evidence; act: SliceActions; now: number }) {
  const who = item.kind === 'review' ? `${item.by || 'A reviewer'} ruled, in code review` : item.kind === 'tests' ? 'Relay ran the tests' : `${item.by || 'An agent'} showed`;
  const said = item.kind === 'review' ? (item.result === 'passed' ? 'It is met.' : item.text || 'It is not shown to be met.') : item.text;
  return (
    <div className="rl-evl">
      <Dot of={item.result === 'passed' ? 'ok' : item.result === 'failed' ? 'bd' : 'no'} />
      <span className="rl-evl-main">
        <span className="rl-evl-who">
          {who} · {agoOf(item.at, now)}
        </span>
        <span>
          <Inline text={said} />
        </span>
        {item.files.length ? (
          <span className="rl-ev-files">
            {item.files.map((file) => (
              <button type="button" key={file} className="rl-ev-file" title="Open this file" onClick={() => act.openFile(file)}>
                <code>{file}</code>
              </button>
            ))}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** Evidence from code that has since changed: kept, folded away, and not counted. */
function Older({ items, act, now }: { items: Evidence[]; act: SliceActions; now: number }) {
  return items.length ? (
    <details className="k-fold rl-ev-older">
      <summary>
        {items.length} from older code: kept, not counted
      </summary>
      {items.map((item) => (
        <EvidenceLine key={item.id} item={item} act={act} now={now} />
      ))}
    </details>
  ) : null;
}

/**
 * A slice's checks, once: what each asks, and (from the moment something is built) how it stands and
 * what shows it, on the code as it is now. With them, the run of the tests Relay made on that code.
 * Evidence from older code is folded under each.
 */
function Checks({ entry, act, now }: { entry: SliceEntry; act: SliceActions; now: number }) {
  const { slice, phase } = entry;
  /** The checks whose fold was changed by hand: one not met starts open, every other closed. */
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const evidence = [...(slice.evidence ?? [])].reverse();
  const tests = evidence.filter((item) => item.checkId === null);
  const lastRun = tests.find((item) => item.current);
  const checks = slice.checks ?? [];
  // (evidence for a check the plan no longer lists is still shown, under its id)
  const stray = [...new Set(evidence.filter((item) => item.checkId !== null && !checks.some((check) => check.id === item.checkId)).map((item) => item.checkId as string))];
  const cards = [...checks, ...stray.map((id) => ({ id, text: `A check the plan no longer lists (${id})`, kind: null, status: null, why: null, evidence: [] as string[] }))].map((check, index) => {
    const own = evidence.filter((item) => item.checkId === check.id);
    return { ...check, now: own.filter((item) => item.current), older: own.filter((item) => !item.current), standing: checkStandingOf(slice, check, index, own) };
  });
  // (the count, as its card in a chat says it: a slice of the pipeline's "N of M checked", by the one reading of its checks)
  const counted = checksCounted(slice, cards.map((card) => card.standing));
  return (
    <>
      <div className="k-label">
        <span>Checks</span>
        <b className={counted.all ? 'rl-ok-text' : ''}>{counted.text}</b>
      </div>
      <div className="k-stack">
        {evidence.length ? (
          <div className={`rl-ev-tests${lastRun ? (lastRun.result === 'passed' ? ' rl-ev-pass' : ' rl-ev-fail') : ''}`}>
            <Dot of={lastRun ? (lastRun.result === 'passed' ? 'ok' : 'bd') : 'no'} />
            <span className="rl-evl-main">
              <b>{lastRun ? (lastRun.result === 'passed' ? 'The tests pass on this code' : 'The tests fail on this code') : 'Relay has not run the tests on this code yet'}</b>
              {lastRun ? (
                <span className="rl-evl-who">
                  <Inline text={`\`${lastRun.text.replace(/: /, '`: ')}`} /> · run by Relay {agoOf(lastRun.at, now)}
                </span>
              ) : null}
              <Older items={tests.filter((item) => item !== lastRun)} act={act} now={now} />
            </span>
          </div>
        ) : null}
        {cards.map((card) => {
          // One line each: what it asks and how it stands. What shows it is a click away; one that is not met is open already
          const open = (counted.built && card.standing.tone === 'bad') !== toggled.has(card.id);
          return (
            <section key={card.id} className={`rl-evc rl-evc-${counted.built ? card.standing.tone : 'quiet'}`}>
              <button type="button" className="rl-evc-head rl-evc-toggle" aria-expanded={open} title={open ? 'Hide what shows it' : 'Show what shows it'} onClick={() => setToggled((current) => new Set(current.has(card.id) ? [...current].filter((id) => id !== card.id) : [...current, card.id]))}>
                <Chevron open={open} />
                <Dot of={!counted.built ? 'no' : card.standing.tone === 'done' ? 'ok' : card.standing.tone === 'bad' ? 'bd' : card.standing.tone === 'work' ? 'wk' : 'no'} />
                <span className="rl-evc-text">
                  <Inline text={card.text} />
                </span>
                {counted.built ? <span className={`k-chip k-chip-${card.standing.tone}`}>{card.standing.word}</span> : null}
              </button>
              {open ? (
                <>
                  {/* (how it is to be proved, and, with nothing recorded for it, what its ruling named) */}
                  <span className="rl-k">
                    {card.kind ? { product: 'Proved in the product', tests: 'Proved by tests', hand: 'Proved by hand' }[card.kind] : 'Judged by the reviewers'}
                    {!card.now.length && card.status === 'met' && card.evidence.length ? ` · shown by ${card.evidence.slice(0, 2).join(', ')}${card.evidence.length > 2 ? ` and ${card.evidence.length - 2} more` : ''}` : ''}
                    {/* (a check proved by tests says why it is not, whatever else was shown for it) */}
                    {(!card.now.length || card.kind === 'tests') && card.status === 'not-met' && card.why ? ` · ${card.why}` : ''}
                  </span>
                  {card.standing.by ? (
                    <div className="rl-evl">
                      <Dot of="ok" />
                      <span className="rl-evl-main">
                        <span className="rl-evl-who">{card.standing.by}</span>
                      </span>
                    </div>
                  ) : null}
                  {card.now.map((item) => (
                    <EvidenceLine key={item.id} item={item} act={act} now={now} />
                  ))}
                  <Older items={card.older} act={act} now={now} />
                </>
              ) : null}
            </section>
          );
        })}
        {!cards.length ? <p className="rl-muted">Its plan lists no checks. They go under "## Acceptance" in its file.</p> : null}
        {!evidence.length && slice.record && (phase === 'done' || phase === 'failed') ? (
          <div className="k-line">
            <span className="rl-muted">What showed each check was not kept for this slice: it is from before Relay kept evidence.</span>
          </div>
        ) : null}
      </div>
    </>
  );
}

type Detail = NonNullable<ActivityEntry['detail']>;
/** Each check proved by tests with the tests named for it (stage 4, the mock-up's A): New, Reused, or No test. */
export function CoversList({ covers }: { covers: NonNullable<Detail['covers']> }) {
  return (
    <>
      {covers.map((check) => (
        <div key={check.n} className="k-tl-said">
          <div className="k-line">
            <b>Check {check.n}</b>
          </div>
          <div className="k-stack">
            <span>
              <Inline text={check.text} />
            </span>
            {check.tests.length ? (
              check.tests.map((test, at) => (
                <div key={at} className="k-line">
                  <span className={`k-chip${test.reused ? '' : ' k-chip-work'}`}>{test.reused ? 'Reused' : 'New'}</span>
                  <code>{test.test}</code>
                </div>
              ))
            ) : (
              <div className="k-line">
                <span className="k-chip k-chip-bad">No test</span>
              </div>
            )}
          </div>
        </div>
      ))}
    </>
  );
}

/** Points a check raised (stage 4): Must or Small, where, what; the builder's answer and the reviewer's ruling under each. */
export function FindingsList({ findings, who }: { findings: NonNullable<Detail['findings']>; /** The reviewer that raised them, when the entry is its. */ who?: string }) {
  return (
    <>
      {findings.map((one, at) => (
        <div key={at} className="k-tl-said">
          <div className="k-line">
            <span className={`k-chip${one.severity === 'must' ? ' k-chip-bad' : ''}`}>{one.severity === 'must' ? 'Must' : 'Small'}</span>
            {one.where ? <code>{one.where}</code> : null}
          </div>
          <div className="k-stack">
            <span>
              <Inline text={one.text} />
            </span>
            {one.answer ? (
              <div className="k-line">
                <b>{one.answer.by}</b>
                <span className={`k-chip ${one.answer.state === 'fixed' ? 'k-chip-done' : 'k-chip-needs'}`}>{one.answer.state === 'fixed' ? 'Fixed' : 'Disputed'}</span>
                {one.answer.why ? (
                  <span>
                    <Inline text={one.answer.why} />
                  </span>
                ) : null}
              </div>
            ) : null}
            {one.ruling ? (
              <div className="k-line">
                <b>{who ?? 'Reviewer'}</b>
                <span className={`k-chip ${one.ruling.state === 'kept' ? 'k-chip-bad' : 'k-chip-done'}`}>{one.ruling.state === 'dropped' ? 'Dropped' : one.ruling.state === 'fixed' ? 'Fixed' : 'Kept'}</span>
                {one.ruling.why ? (
                  <span>
                    <Inline text={one.ruling.why} />
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ))}
    </>
  );
}
