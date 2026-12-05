import { useContext } from 'react';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import type { Decision, Investigation } from '../../../src/shared/contracts/trace';
import type { Bridge } from '../bridge';
import { tokenCount } from '../efficiency/SliceUsage';
import { InsideRelay } from '../inside';
import { Button, Chip, KindMark, Label } from '../kit';
import { workingLine } from '../shell/Slices';
import type { SliceEntry } from '../shell/model';
import { useView } from '../views';
import { decisionDate } from './Decisions';

/** An investigation's mark: a spike was tried in a throwaway copy, a look only looked. */
export const investigationKind = (one: Investigation) => (one.mode === 'spike' ? 'spike' : 'question');

/** The slices a question led to: those whose plan names it, or names a decision it led to, in roadmap order. */
export function questionLedTo(one: Investigation, decisions: readonly Decision[], entries: readonly SliceEntry[]): SliceEntry[] {
  const via = new Set(decisions.filter((decision) => decision.investigationId === one.id).map((decision) => decision.id));
  return entries.filter((entry) => entry.slice.fromInvestigation === one.id || (entry.slice.fromDecision ? via.has(entry.slice.fromDecision) : false));
}

/** "2026-12-04" from a moment, for `decisionDate`. */
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

export interface InvestigationDrawerProps {
  investigation: Investigation;
  /** The milestone's decisions, for those this question led to. */
  decisions: Decision[];
  /** The milestone's slices, for those this question led to. */
  entries: SliceEntry[];
  /** Where its agent's working line is read from while it runs (the view `dashboard`); left out, "running". */
  bridge?: Bridge;
  openChat(sessionId: string): void;
  onSlice(specPath: string): void;
  /** Shows a decision on the milestone; left out, its row is not a link. */
  onDecision?(id: string): void;
}

/**
 * A question's drawer: how it stands, its agent, the question, when and what it cost, the Answer, its report (or its
 * chat when it has no report file), then the chain: the chat it came from, and the decisions and slices it led to.
 */
export function InvestigationDrawer({ investigation: one, decisions, entries, bridge, openChat, onSlice, onDecision }: InvestigationDrawerProps) {
  const openFile = useContext(InsideRelay)?.openFile;
  const running = one.state === 'running';
  const led = decisions.filter((decision) => decision.investigationId === one.id);
  const slices = questionLedTo(one, decisions, entries);
  const meta = [decisionDate(dayOf(one.answeredAt ?? one.startedAt)), one.minutes !== null ? `${one.minutes} min` : null, one.tokens !== null ? `${tokenCount(one.tokens)} tokens` : null].filter(Boolean);
  const session = one.sessionId;
  return (
    <div className="inv-d">
      <div className="inv-d-top">
        {running ? (
          <Chip tone="work" spin>
            Running
          </Chip>
        ) : (
          <Chip tone="done">Answered</Chip>
        )}
        {one.agent ? <span className="inv-d-agent">{one.agent}</span> : null}
        <KindMark kind={investigationKind(one)} />
      </div>
      <h3 className="inv-d-q">{one.question}</h3>
      <p className="inv-d-meta">{meta.join(' · ')}</p>
      {running ? <WorkingLine bridge={bridge} investigation={one} /> : null}
      <div className="inv-d-answer">
        <Label>Answer</Label>
        {running || !one.answer ? <span className="inv-d-faint">Not yet.</span> : <span>{one.answer}</span>}
      </div>
      {one.reportPath && openFile ? (
        <Button onClick={() => openFile(one.reportPath as string)}>Read the report</Button>
      ) : session ? (
        <Button onClick={() => openChat(session)}>Open its chat</Button>
      ) : null}
      <dl className="inv-chain">
        <dt>Came from</dt>
        <dd>
          {one.askedIn ? (
            <ChainLink onClick={() => openChat(one.askedIn as string)} text="The chat it was asked in" />
          ) : (
            <span className="inv-d-faint">Nothing recorded</span>
          )}
        </dd>
        <dt>Led to</dt>
        <dd>
          {!led.length && !slices.length ? <span className="inv-d-faint">Nothing yet</span> : null}
          {led.map((decision) =>
            onDecision ? (
              <ChainLink key={decision.id} onClick={() => onDecision(decision.id)} text={decision.sentence} end={decisionDate(decision.date)} />
            ) : (
              <span key={decision.id} className="inv-link">
                <span className="inv-link-x">{decision.sentence}</span>
              </span>
            ),
          )}
          {slices.map((entry) => (
            <ChainLink key={entry.slice.specPath} onClick={() => onSlice(entry.slice.specPath)} text={`${entry.n} · ${entry.slice.title}`} />
          ))}
        </dd>
      </dl>
    </div>
  );
}

function ChainLink({ text, end, onClick }: { text: string; end?: string; onClick(): void }) {
  return (
    <button type="button" className="inv-link" onClick={onClick}>
      <span className="inv-link-x">{text}</span>
      {end ? <span className="inv-link-k">{end}</span> : null}
      <span aria-hidden="true"> ›</span>
    </button>
  );
}

/** While it runs: its agent's working line when its chat is at work, else "running". */
function WorkingLine({ bridge, investigation }: { bridge?: Bridge; investigation: Investigation }) {
  const line = bridge && investigation.working && investigation.sessionId ? <FromDashboard bridge={bridge} sessionId={investigation.sessionId} /> : 'running';
  return <p className="inv-d-now">{line}</p>;
}

function FromDashboard({ bridge, sessionId }: { bridge: Bridge; sessionId: string }) {
  const dashboard = useView<Dashboard>(bridge, 'dashboard');
  const work = dashboard?.now.find((each) => each.sessionId === sessionId);
  return <>{(work && workingLine(work.root)) ?? 'running'}</>;
}
