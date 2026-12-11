import type { RpcOutput, RunId } from '@relay-v3/contract';
import { Check, ChevronRight, Hand, Square, Workflow } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '../ui/badge';
import { messageOf } from '../transport/error';
import { Button } from '../ui/button';
import { RelayLoader } from '../ui/relay-logo';
import { StatusBadge } from '../ui/status-badge';
import { STEP_STATUS_TONE, StatusDot, type StatusTone } from '../ui/status-dot';
import { Textarea } from '../ui/textarea';
import type { PlaybookRun, PlaybookStep } from './chat-exchanges';
import { InlineCard } from './InlineCard';
import { RecordRow } from './TurnArtifactsCard';

/** The owner's answer to a gate: approve it (with an optional steering note) or stop the run. */
export type ResolveGate = (runId: RunId, approve: boolean, note?: string) => Promise<unknown>;

/** What a playbook card does, given by the screen that knows the project; a feed without them only shows the run. */
export interface PlaybookActions {
  /** Stops the run (`pipeline.stop` `run`). */
  readonly stop: (runId: RunId) => Promise<unknown>;
  /** Answers the human gate the run waits at (`pipeline.resolve` `playbookGate`): approve to carry on (the note steers the steps after it), or stop the run. */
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

const STEP_WORD: Readonly<Record<PlaybookStep['status'], string>> = { pending: 'Pending', running: 'Running', waiting: 'Waiting for approval', succeeded: 'Succeeded', failed: 'Failed', stopped: 'Stopped' };

/**
 * A playbook run Lead, the owner or one of the project's triggers started in this chat: its workflow, what it was asked, each step as it goes (a step
 * that ran opens its transcript), what each step kept, and Stop while it runs. The engine rewrites the one card in place.
 */
export function PlaybookRunCard({ run, actions, openRecord }: PlaybookRunCardProps) {
  const running = run.state === 'running';
  const waiting = run.state === 'awaiting_gate';
  const style = RUN_STYLE[run.state];
  const done = run.steps.filter((step) => step.status === 'succeeded').length;
  return (
    <InlineCard
      icon={running ? <RelayLoader label="Playbook running" /> : waiting ? <Hand /> : <Workflow />}
      badge={
        <>
          <StatusBadge tone={style.tone}>{style.word}</StatusBadge>
          {run.initiatedBy === 'trigger' && <Badge variant="outline">Trigger</Badge>}
          <span className="ml-auto text-xs text-muted-foreground tabular-nums">
            {done}/{run.steps.length} steps
          </span>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-sm font-medium" title={run.title}>
          {run.title}
        </span>
        <span className="truncate text-xs text-muted-foreground" title={run.workflowSlug}>
          {run.workflowSlug}
        </span>
      </div>
      {run.objective !== '' && <p className="line-clamp-3 text-sm break-words text-muted-foreground">{run.objective}</p>}
      <ol className="-mx-2 flex min-w-0 flex-col gap-0.5" aria-label="Steps">
        {run.steps.map((step) => (
          <li key={step.name} className="min-w-0">
            <StepRow step={step} onOpen={actions !== null && step.sessionId !== null ? () => actions.openStep(run, step) : null} />
            {step.gateNote !== undefined && <p className="pl-4 text-xs break-words text-muted-foreground">Your note: {step.gateNote}</p>}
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
      {run.error !== null && <p className="text-sm break-words text-destructive">{run.error}</p>}
      {running && actions !== null && <StopRun runId={run.runId} stop={actions.stop} />}
      {waiting && actions !== null && <GateControl runId={run.runId} resolveGate={actions.resolveGate} />}
    </InlineCard>
  );
}

const ROW = 'flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-1.5 text-left';

/** A step: how it stands, its name and kind; it opens its transcript once it has one. */
export function StepRow({ step, onOpen }: { readonly step: PlaybookStep; readonly onOpen: (() => void) | null }) {
  const body = (
    <>
      <StatusDot tone={STEP_STATUS_TONE[step.status]} label={STEP_WORD[step.status]} />
      <span className="min-w-0 flex-1 truncate text-sm" title={step.name}>
        {step.name}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground">{step.type}</span>
    </>
  );
  if (onOpen === null) return <div className={ROW}>{body}</div>;
  return (
    <Button variant="ghost" className={`${ROW} h-auto cursor-pointer justify-start font-normal`} onClick={onOpen} aria-label={`Open ${step.name} transcript`}>
      {body}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
    </Button>
  );
}

/** One ask at a time: busy while it is out, and why it failed if it did. The card itself shows the outcome once the engine rewrites it. */
function useAsk() {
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
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" disabled={busy} onClick={() => ask(() => stop(runId))}>
        <Square />
        {busy ? 'Stopping…' : 'Stop'}
      </Button>
      {error !== null && <span className="min-w-0 text-sm break-words text-destructive">{error}</span>}
    </div>
  );
}

/**
 * What a run parked at its human gate asks of the owner: an optional note that steers the steps after the gate, then
 * Approve & continue or Stop. Both are disabled while one answer is out; a refused answer says why and can be sent again.
 */
export function GateControl({ runId, resolveGate }: { readonly runId: RunId; readonly resolveGate: ResolveGate }) {
  const [note, setNote] = useState('');
  const { busy, error, ask } = useAsk();
  const answer = (approve: boolean) => ask(() => resolveGate(runId, approve, note.trim() === '' ? undefined : note));
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Textarea aria-label="Note for the next steps" placeholder="Optional: steer the steps after this gate" value={note} disabled={busy} onChange={(event) => setNote(event.target.value)} />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy} onClick={() => answer(true)}>
          <Check />
          Approve &amp; continue
        </Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => answer(false)}>
          <Square />
          Stop
        </Button>
      </div>
      {error !== null && <p role="alert" className="text-sm break-words text-destructive">{error}</p>}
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
