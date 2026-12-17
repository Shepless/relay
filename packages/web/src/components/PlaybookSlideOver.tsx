import { recordUrlOf, type RpcOutput, type RunId } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { AgentTranscriptSlideOver, useNow } from './AgentTranscriptSlideOver';
import { GateBar, StopBar } from './PlaybookGateBar';
import { RUN_STYLE, stepAgentOf, type PlaybookActions } from './PlaybookRunCard';
import { ChatMarkdown } from './ChatMarkdown';
import { displaySubject, plainTitle, remainingMarkdown } from './display-subject';
import { Skeleton } from './relay/Extras';
import { Button } from './relay/Button';
import { StatusDot, StatusIcon, STEP_STATUS_TONE } from './relay/Status';
import { Sheet } from './relay/Templates';
import { OpenedRecord } from './records';
import { duration, ModelPill, StepGlyph, TimelineRow, TranscriptButton } from './SliceStepTrack';
import { StepHandoffPill } from './StepHandoffPill';
import { StepTokenBadge } from './StepTokenBadge';
import { RecordRow } from './TurnArtifactsCard';

type Run = ViewValue<'workRail'>['playbooks'][number];
type Step = Run['steps'][number];
type Dispatch = NonNullable<RpcOutput<'pipeline.runs'>['runs'][number]['steps']>[number];

interface PlaybookSlideOverProps {
  readonly projectId: string;
  /** The run shown, or null when the slide-over is closed. */
  readonly runId: RunId | null;
  readonly actions: Pick<PlaybookActions, 'stop' | 'resolveGate'>;
  readonly onClose: () => void;
}

/**
 * One playbook run in an inspector sheet, as `SliceSlideOver` shows a slice: its objective and each step as it goes
 * (what it kept opens in the viewer, a step that ran opens its transcript), then what the run waits for: Stop while it
 * runs, the gate's Approve / Redo / Stop while it waits. Followed live from the `workRail` view while open.
 */
export function PlaybookSlideOver({ runId, ...body }: PlaybookSlideOverProps) {
  return runId === null ? null : <PlaybookBody key={runId} runId={runId} {...body} />;
}

function PlaybookBody({ projectId, runId, actions, onClose }: Omit<PlaybookSlideOverProps, 'runId'> & { readonly runId: RunId }) {
  const rail = useLastReady(useView({ name: 'workRail', projectId }));
  const run = rail?.playbooks.find((each) => each.runId === runId) ?? null;
  const [openedStep, setOpenedStep] = useState<Step | null>(null);
  const { record, recordError, setRecordError, openRecord, closeRecord } = useOpenedRecord();
  const title = run === null ? 'Playbook' : displaySubject(run.objective, workflowName(run));
  const watched = useWatchedStep(run, openedStep, title);
  const details = usePlaybookRunDetails(projectId, runId, runKeyOf(run));
  return (
    <>
      <Sheet
        open
        onOpenChange={(open) => !open && onClose()}
        kind="inspector"
        className="max-md:h-[92vh]"
        wrapTitle title={title}
        badges={run === null ? undefined : <RunMetadata run={run} title={title} />}
        footer={run === null ? undefined : runFooter(run, actions)}
      >
        <div className="flex min-w-0 flex-col gap-4 px-4 py-4 text-[13px] md:px-6">
          {run === null ? (
            rail === null ? <div aria-busy="true" aria-label="Loading playbook"><Skeleton className="shimmer h-20" /></div> : <p className="text-muted-foreground">This run is no longer on the rail.</p>
          ) : (
            <RunBody title={title} projectId={projectId} run={run} details={details} openRecord={openRecord} onOpenStep={setOpenedStep} />
          )}
          {recordError !== null && <p role="alert" className="small break-words text-destructive">{recordError}</p>}
        </div>
      </Sheet>
      {record !== null && <OpenedRecord record={{ path: record, url: recordUrlOf(projectId, record) }} onClose={closeRecord} onFail={setRecordError} />}
      <AgentTranscriptSlideOver projectId={projectId} agent={watched} onClose={() => setOpenedStep(null)} />
    </>
  );
}

/** Re-fetch only when the run's state or a step's status/end changes, never on the rail's other patches. */
const runKeyOf = (run: Run | null) => (run === null ? '' : `${run.state}|${run.steps.map((step) => `${step.status}:${step.endedAt ?? ''}`).join(',')}`);

interface RunDetails {
  /** Each step name's latest dispatch (its tokens and handoff), as `pipeline.runs` last read them. */
  readonly byStep: ReadonlyMap<string, Dispatch>;
  readonly failed: boolean;
}

/**
 * The run's dispatches (tokens, handoffs) read lazily with `pipeline.runs({ scope: 'one' })`: this only mounts while the
 * sheet is open, and `runKey` re-reads it as steps transition. A failed read keeps what was shown and says so quietly.
 */
function usePlaybookRunDetails(projectId: string, runId: RunId, runKey: string): RunDetails {
  const socket = useTransport();
  const [details, setDetails] = useState<RunDetails>({ byStep: new Map(), failed: false });
  useEffect(() => {
    if (runKey === '') return; // the run is not on the rail yet
    let current = true;
    socket.call('pipeline.runs', { scope: 'one', runId }, projectId).then(
      (out) => {
        if (!current) return;
        const byStep = new Map<string, Dispatch>();
        for (const dispatch of [...(out.runs[0]?.steps ?? [])].sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity))) byStep.set(dispatch.name, dispatch);
        setDetails({ byStep, failed: false });
      },
      () => current && setDetails((previous) => ({ ...previous, failed: true })),
    );
    return () => { current = false; };
  }, [socket, projectId, runId, runKey]);
  return details;
}

/** The kept record open in the viewer, and why it failed to open (said in the sheet). */
function useOpenedRecord() {
  const [record, setRecord] = useState<string | null>(null);
  const [recordError, setRecordError] = useState<string | null>(null);
  const openRecord = useCallback((path: string) => { setRecordError(null); setRecord(path); }, []);
  const closeRecord = useCallback(() => setRecord(null), []);
  return { record, recordError, setRecordError, openRecord, closeRecord };
}

/** The opened step's transcript agent, following the run as the view patches it; a step that left the run stays as
 * opened, a running attempt read as failed. */
function useWatchedStep(run: Run | null, openedStep: Step | null, title: string) {
  return useMemo(() => {
    if (openedStep === null) return null;
    const live = run?.steps.find((step) => step.name === openedStep.name && step.sessionId === openedStep.sessionId);
    return stepAgentOf(title, live ?? (openedStep.status === 'running' ? { ...openedStep, status: 'failed' } : openedStep));
  }, [openedStep, run, title]);
}

function workflowName(run: Run) {
  const words = run.workflowSlug.replace(/[_-]+/g, ' ').trim();
  return plainTitle(run.title) || words.charAt(0).toUpperCase() + words.slice(1);
}

function RunMetadata({ run, title }: { readonly run: Run; readonly title: string }) {
  const style = RUN_STYLE[run.state];
  const now = useNow(run.state === 'running');
  const workflow = workflowName(run);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
      <StepGlyph name={run.workflowSlug} />
      {title !== workflow && <><span className="wrap-anywhere">{workflow}</span> · </>}
      <span className="inline-flex items-center gap-1"><StatusDot tone={style.tone} />{style.word}</span> ·
      <span>{duration((run.state === 'running' ? now : run.updatedAt) - run.createdAt)}</span> ·
      <span>{run.steps.filter((step) => step.status === 'succeeded').length}/{run.steps.length} steps</span>
    </div>
  );
}

/** The sticky bar: Stop while running, the gate's answers while it waits; none (so the sheet draws no empty footer) after. */
function runFooter(run: Run, actions: PlaybookSlideOverProps['actions']): ReactNode | undefined {
  if (run.state === 'running') return <StopBar runId={run.runId} stop={actions.stop} />;
  if (run.state === 'awaiting_gate') return <GateBar runId={run.runId} steps={run.steps} resolveGate={actions.resolveGate} />;
  return undefined;
}

const noCards = () => null;

function Objective({ objective }: { readonly objective: string }) {
  const [expanded, setExpanded] = useState(false);
  if (!objective.trim()) return null;
  const long = objective.length > 280 || objective.split('\n').length > 4;
  return (
    <section aria-label="Objective" className="min-w-0 wrap-anywhere">
      <div className={long && !expanded ? 'max-h-28 overflow-hidden' : undefined}>
        <ChatMarkdown text={objective} streaming={false} renderCard={noCards} />
      </div>
      {long && <Button variant="ghost" size="sm" className="text-primary max-md:min-h-11" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show less' : 'Show more'}</Button>}
    </section>
  );
}

interface RunBodyProps {
  readonly title: string;
  readonly projectId: string;
  readonly run: Run;
  readonly details: RunDetails;
  readonly openRecord: (path: string) => void;
  readonly onOpenStep: (step: Step) => void;
}

function RunBody({ title, projectId, run, details, openRecord, onOpenStep }: RunBodyProps) {
  const now = useNow(run.steps.some((step) => step.status === 'running'));
  return (
    <>
      <Objective objective={remainingMarkdown(run.objective, title)} />
      {details.failed && <p className="caption text-muted-foreground">Token and handoff details are unavailable right now.</p>}
      <ol className="flex min-w-0 flex-col" aria-label="Steps">
        {run.steps.map((step, index) => (
          <StepItem key={step.name} step={step} dispatch={details.byStep.get(step.name)} projectId={projectId} number={index + 1} now={now} openRecord={openRecord} onOpen={step.sessionId === null ? null : () => onOpenStep(step)} />
        ))}
      </ol>
      {run.error !== null && <p role="alert" className="small break-words text-destructive">{run.error}</p>}
    </>
  );
}

interface StepItemProps {
  readonly step: Step;
  readonly projectId: string;
  readonly dispatch: Dispatch | undefined;
  readonly number: number;
  readonly now: number;
  readonly openRecord: (path: string) => void;
  readonly onOpen: (() => void) | null;
}

const STEP_WORD: Readonly<Record<Step['status'], string>> = { pending: 'Pending', running: 'Running', waiting: 'Waiting for approval', succeeded: 'Succeeded', failed: 'Failed', stopped: 'Stopped' };

/** A step's latest dispatch: its token spend, and the handoff it passed on when one was kept. */
function StepDispatchDetails({ projectId, dispatch }: { readonly projectId: string; readonly dispatch: Dispatch }) {
  return (
    <>
      <StepTokenBadge step={dispatch} className="self-start" />
      {dispatch.handoff != null && dispatch.dispatchId != null && <StepHandoffPill projectId={projectId} dispatchId={dispatch.dispatchId} handoff={dispatch.handoff} />}
    </>
  );
}

/** One step on the vertical stepper: status icon on the connector line, name, route pill, time, what it said and kept. */
function StepItem({ step, projectId, dispatch, number, now, openRecord, onOpen }: StepItemProps) {
  return (
    <TimelineRow name={step.name} marker={<span role="img" aria-label={STEP_WORD[step.status]}><StatusIcon tone={STEP_STATUS_TONE[step.status]} /></span>}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <StepGlyph name={step.name} />
        <span className="small min-w-0 wrap-anywhere font-medium">{number}. {plainTitle(step.name)}</span>
        {step.model !== undefined && <ModelPill model={step.model} runner={step.runner} />}
        {step.startedAt !== null && <span className="caption text-muted-foreground">{duration((step.endedAt ?? now) - step.startedAt)}</span>}
        {onOpen !== null && <TranscriptButton name={step.name} onOpen={onOpen} />}
      </div>
      {dispatch !== undefined && <StepDispatchDetails projectId={projectId} dispatch={dispatch} />}
      {step.summary !== undefined && step.summary !== '' && <p className="small break-words text-muted-foreground">{plainTitle(step.summary)}</p>}
      {step.gateNote !== undefined && <p className="caption break-words text-muted-foreground">Your note: {step.gateNote}</p>}
      {step.artifacts.length > 0 && (
        <ul className="flex min-w-0 flex-col gap-1">
          {step.artifacts.map((artifact) => (
            <li key={artifact.path} className="flex min-w-0 items-center gap-1 rounded-md bg-card pr-1">
              <div className="min-w-0 flex-1"><RecordRow artifact={artifact} openRecord={null} /></div>
              <Button variant="ghost" size="sm" onClick={() => openRecord(artifact.path)} aria-label={`Open ${artifact.title}`}>Open</Button>
            </li>
          ))}
        </ul>
      )}
    </TimelineRow>
  );
}
