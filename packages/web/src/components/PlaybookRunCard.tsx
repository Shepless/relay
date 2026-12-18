import type { RpcOutput, RunId } from '@relay-v3/contract';
import { useEffect, useState, type ReactElement } from 'react';
import { messageOf } from '../transport/error';
import { formatElapsed } from './update-splash-state';
import { stepLabel } from './roadmap-card-model';
import { S1StepTrack, StepNode } from './StepTrack';
import { Textarea } from '../ui/textarea';
import type { PlaybookRun, PlaybookStep } from './chat-exchanges';
import { CardStatus, CardActions, InlineCard } from './InlineCard';
import { plainTitle, remainingMarkdown } from './display-subject';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import type { StatusTone } from './relay/Status';
import { RecordRow } from './TurnArtifactsCard';

/** The owner's answer to a gate: approve it (with an optional steering note), stop the run, or `revise`: send the step before the gate back with the note as feedback. */
export type ResolveGate = (runId: RunId, approve: boolean, note?: string, revise?: boolean) => Promise<unknown>;

/** The `pipeline.resolve` input for an answer to a gate; `revise` and `note` ride along only when given, so approve and stop keep their plain shape. */
export const playbookGateInput = (runId: RunId, approve: boolean, note?: string, revise?: boolean) =>
  ({ of: 'playbookGate' as const, runId, approve, ...(note === undefined ? {} : { note }), ...(revise ? { revise: true } : {}) });

/** What a playbook card does, given by the screen that knows the project; a feed without them only shows the run. */
export interface PlaybookActions {
  /** Stops the run (`pipeline.stop` `run`). */
  readonly stop: (runId: RunId) => Promise<unknown>;
  /** Answers the human gate the run waits at (`pipeline.resolve` `playbookGate`): approve to carry on (the note steers the steps after it), redo the step before the gate, or stop the run. */
  readonly resolveGate: ResolveGate;
  /** Opens a step's transcript (a step that has a session). */
  readonly openStep: (run: PlaybookRun, step: PlaybookStep) => void;
}

interface PlaybookRunCardProps {
  readonly run: PlaybookRun;
  readonly actions: PlaybookActions | null;
  /** Opens a kept report, design or screenshot in the viewer; null where records cannot be opened. */
  readonly openRecord: ((path: string) => void) | null;
}

/** A run's state as a tone and word, shared by the chat card and the Triggers screen. */
export const RUN_STYLE: Readonly<Record<PlaybookRun['state'], { readonly tone: StatusTone; readonly word: string }>> = {
  running: { tone: 'building', word: 'Running' },
  awaiting_gate: { tone: 'needs_user', word: 'Waiting for approval' },
  completed: { tone: 'completed', word: 'Completed' },
  failed: { tone: 'failed', word: 'Failed' },
  stopped: { tone: 'archived', word: 'Stopped' },
};

export const STEP_WORD: Readonly<Record<PlaybookStep['status'], string>> = { pending: 'Pending', running: 'Running', waiting: 'Waiting for approval', succeeded: 'Succeeded', failed: 'Failed', stopped: 'Stopped' };

export const TRACK_STATE = {
  pending: 'pending', running: 'active', waiting: 'needs_user', succeeded: 'done', failed: 'failed', stopped: 'failed',
} as const;

export function spent(ms: number | null | undefined) {
  if (ms == null) return '';
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? ` (${seconds}s)` : ` (${Math.floor(seconds / 60)}m ${seconds % 60}s)`;
}

export function playbookStepMs({ status, startedAt, endedAt }: Pick<PlaybookStep, 'status' | 'startedAt' | 'endedAt'>, now: number) {
  const end = endedAt ?? (status === 'running' ? now : null);
  return startedAt === null || end === null ? null : end - startedAt;
}

function RunProgress({ run, actions, attachments, children }: Omit<PlaybookRunCardProps, 'openRecord'> & { attachments: string; children: ReactElement }) {
  const running = run.state === 'running';
  const prompt = running ? '' : objectiveOf(run);
  const start = running ? run.steps.find(step => step.startedAt !== null)?.startedAt : null;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (start == null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [start]);
  return <>
    {run.steps.length > 1 && <S1StepTrack steps={run.steps.map(step => {
      const label = stepLabel(step.name);
      const state = TRACK_STATE[step.status];
      if (state !== 'active') return { label, state };
      return { label, state, tooltip: `${label} · Running${spent(playbookStepMs(step, now))}` };
    })} />}
    <div className="flex min-w-0 flex-wrap items-start gap-2">
      {prompt && <p className="basis-full text-muted-foreground">{prompt}</p>}
      <details className="group min-w-0 flex-1 open:basis-full">
        <summary className="caption flex min-h-11 cursor-pointer list-none items-center gap-1 text-muted-foreground md:min-h-7">
          <Icon name="chevron-right" size={14} className="group-open:rotate-90" />
          <RunRoute run={run} attachments={attachments} />
          {start != null && <> · <span className="shrink-0 tabular-nums">{formatElapsed(now - start)}</span></>}
        </summary>
        {children}
      </details>
      {running && actions !== null && <StopRun runId={run.runId} stop={actions.stop} />}
    </div>
  </>;
}

export function PlaybookRunCard(props: PlaybookRunCardProps) {
  const { run, actions } = props;
  const title = plainTitle(run.title) || run.workflowSlug;
  const waiting = run.state === 'awaiting_gate';
  const style = RUN_STYLE[run.state];
  const count = run.steps.reduce((total, step) => total + step.artifacts.length, 0);
  const attachments = count ? ` · ${count} attachment${count === 1 ? '' : 's'}` : '';
  if (!waiting && run.state !== 'running') {
    return (
      <InlineCard label={style.word} success={style.tone === 'completed'} summary={title + attachments}>
        <RunDetails {...props} />
      </InlineCard>
    );
  }
  return (
    <InlineCard
      icon={<Icon name="workflow" />}
      tone={waiting ? 'warning' : 'secondary'}
      badge={
        <>
          <strong className="min-w-0 flex-1 truncate font-semibold" title={title}>{title}</strong>
          {run.initiatedBy === 'trigger' && <span className="caption text-muted-foreground">Trigger</span>}
          <CardStatus tone={style.tone}>{waiting ? 'Needs approval' : style.word}</CardStatus>
        </>
      }
    >
      <RunProgress run={run} actions={actions} attachments={attachments}>
        <RunDetails {...props} />
      </RunProgress>
      {waiting && actions !== null && <GateControl compact runId={run.runId} steps={run.steps} resolveGate={actions.resolveGate} />}
    </InlineCard>
  );
}

function RunRoute({ run, attachments }: { run: PlaybookRun; attachments: string }) {
  const single = run.steps.length === 1 ? run.steps[0] : undefined;
  const { model, effort } = single ?? run.steps.find((step) => step.status === 'running') ?? {};
  return <>
    {single && <>
      <StepNode state={TRACK_STATE[single.status]} label={STEP_WORD[single.status]} />
      <span className="truncate font-medium text-foreground">{stepLabel(single.name)}</span>
    </>}
    <span className="truncate">
      {model ? <>{single && ' · '}{model}</> : !single && run.workflowSlug}
      {model && effort && <> · <span className="capitalize">{effort}</span></>}
      {attachments}
    </span>
  </>;
}

const objectiveOf = (run: PlaybookRun) => plainTitle(remainingMarkdown(run.objective, plainTitle(run.title) || run.workflowSlug));

function RunDetails({ run, actions, openRecord }: PlaybookRunCardProps) {
  const objective = run.state === 'awaiting_gate' ? '' : objectiveOf(run);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {objective !== '' && <p className="small break-words text-muted-foreground">{objective}</p>}
      <ol className="-mx-2 flex min-w-0 flex-col gap-0.5" aria-label="Steps">
        {run.steps.map((step) => (
          <li key={step.name} className="min-w-0">
            <StepRow step={step} onOpen={actions !== null && step.sessionId !== null ? () => actions.openStep(run, step) : null} />
            {step.gateNote !== undefined && <p className="caption pl-4 break-words text-muted-foreground">Your note: {step.gateNote}</p>}
            {step.artifacts.length > 0 && (
              <ul className="flex min-w-0 flex-col gap-0.5 pl-4">
                {step.artifacts.map((artifact) => (
                  <li key={artifact.path} className="min-w-0">
                    <RecordRow artifact={artifact} openRecord={openRecord} />
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ol>
      {run.error !== null && <p className="small break-words text-destructive">{run.error}</p>}
    </div>
  );
}

const ROW = 'flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left md:min-h-7';

/** A step: how it stands, its name and kind; it opens its transcript once it has one. */
export function StepRow({ step, onOpen }: { readonly step: PlaybookStep; readonly onOpen: (() => void) | null }) {
  const body = (
    <>
      <StepNode state={TRACK_STATE[step.status]} label={STEP_WORD[step.status]} />
      <span className="small min-w-0 flex-1 truncate" title={step.name}>
        {step.name}
      </span>
      <span className="caption shrink-0 text-muted-foreground">{step.type}</span>
    </>
  );
  if (onOpen === null) return <div className={ROW}>{body}</div>;
  return (
    <Button variant="ghost" className={`${ROW} h-auto cursor-pointer justify-start font-normal`} onClick={onOpen} aria-label={`Open ${step.name} transcript`}>
      {body}
      <Icon name="chevron-right" className="text-muted-foreground" />
    </Button>
  );
}

/** One ask at a time: busy while it is out, and why it failed if it did. The card itself shows the outcome once the engine rewrites it. */
export function useAsk() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ask = (send: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    send().then(
      () => setBusy(false),
      (failure: unknown) => {
        setBusy(false);
        setError(messageOf(failure));
      },
    );
  };
  return { busy, error, ask };
}

/** Stop, disabled while asked; why it failed if it did. The card itself shows the run stopped once the engine says so. */
export function StopRun({ runId, stop }: { readonly runId: RunId; readonly stop: PlaybookActions['stop'] }) {
  const { busy, error, ask } = useAsk();
  return (
    <CardActions>
      <Button size="sm" icon="square" disabled={busy} onClick={() => ask(() => stop(runId))}>
        {busy ? 'Stopping…' : 'Stop'}
      </Button>
      {error !== null && <span className="small min-w-0 break-words text-destructive">{error}</span>}
    </CardActions>
  );
}

/** The step an owner can send back at the gate the run waits at: the last non-gate step before it, as the engine picks it; null when none precedes it. */
const redoStepOf = (steps: readonly { readonly name: string; readonly type: string; readonly status: string }[]): string | null => {
  const gateAt = steps.findIndex((step) => step.type === 'gate' && step.status === 'waiting');
  return gateAt < 0 ? null : (steps.slice(0, gateAt).findLast((step) => step.type !== 'gate')?.name ?? null);
};

/**
 * What a run parked at its human gate asks of the owner: a note, then Approve & continue (the note steers the steps after the
 * gate), Redo the step before it (the note is the feedback, so it is required) or Stop. All are disabled while one answer is
 * out; a refused answer says why and can be sent again.
 */
export function GateControl({ runId, steps, resolveGate, compact = false }: { readonly compact?: boolean; readonly runId: RunId; readonly steps: Parameters<typeof redoStepOf>[0]; readonly resolveGate: ResolveGate }) {
  const [note, setNote] = useState('');
  const [needsNote, setNeedsNote] = useState(false);
  const { busy, error, ask } = useAsk();
  const redoStep = redoStepOf(steps);
  const kept = note.trim() === '' ? undefined : note;
  const answer = (approve: boolean) => {
    setNeedsNote(false);
    ask(() => resolveGate(runId, approve, kept));
  };
  const redo = () => {
    if (kept === undefined) return setNeedsNote(true);
    setNeedsNote(false);
    ask(() => resolveGate(runId, false, kept, true));
  };
  const problem = needsNote && redoStep !== null ? `Say what ${redoStep} should change, then redo it.` : error;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Textarea
        className={compact ? 'min-h-10' : undefined}
        aria-label="Note for the next steps"
        placeholder={redoStep === null ? 'Optional: steer the steps after this gate' : `Optional to approve; required to redo ${redoStep}`}
        value={note}
        disabled={busy}
        onChange={(event) => { setNote(event.target.value); setNeedsNote(false); }}
      />
      <CardActions>
        <Button variant="primary" size="sm" icon="check" disabled={busy} onClick={() => answer(true)}>
          {compact ? 'Approve' : 'Approve & continue'}
        </Button>
        {redoStep !== null && (
          <Button size="sm" icon="rotate-ccw" disabled={busy} onClick={redo}>
            {compact ? 'Revise' : `Redo ${redoStep}`}
          </Button>
        )}
        <Button variant="ghost" className="text-destructive" size="sm" icon="square" disabled={busy} onClick={() => answer(false)}>
          Stop
        </Button>
      </CardActions>
      {problem !== null && <p role="alert" className="small break-words text-destructive">{problem}</p>}
    </div>
  );
}

/** An agent session as the transcript slide-over shows it (read from contract, not `lead-chat-state`, so no import cycle forms). */
type RunningAgent = NonNullable<RpcOutput<'chat.list'>['running']>[number];

const STEP_AGENT_STATE: Readonly<Record<PlaybookStep['status'], RunningAgent['state']>> = {
  pending: 'running', running: 'running', waiting: 'running', succeeded: 'done', failed: 'failed', stopped: 'failed',
};

/** A playbook step's session as the transcript slide-over shows an agent; null before it has one. */
export function stepAgentOf(title: string, step: PlaybookStep): RunningAgent | null {
  if (step.sessionId === null) return null;
  const state = STEP_AGENT_STATE[step.status];
  return { sessionId: step.sessionId, agent: step.name, title: `${title} · ${step.name}`, kind: 'worker', state, startedAt: step.startedAt ?? 0, endedAt: state === 'running' ? null : step.endedAt };
}
