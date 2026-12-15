import { recordUrlOf, type RpcOutput, type RunId } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { AgentTranscriptSlideOver, useNow } from './AgentTranscriptSlideOver';
import { GateBar, StopBar } from './PlaybookGateBar';
import { RUN_STYLE, stepAgentOf, type PlaybookActions } from './PlaybookRunCard';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { StatusBadge, StatusIcon, STEP_STATUS_TONE } from './relay/Status';
import { Sheet } from './relay/Templates';
import { OpenedRecord } from './records';
import { duration } from './SliceStepTrack';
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
  const title = run === null ? 'Playbook' : subjectOf(run);
  const watched = useWatchedStep(run, openedStep, title);
  const details = usePlaybookRunDetails(projectId, runId, runKeyOf(run));
  return (
    <>
      <Sheet
        open
        onOpenChange={(open) => !open && onClose()}
        kind="inspector"
        className="max-md:h-[92vh]"
        title={title}
        badges={run === null ? undefined : <RunBadges run={run} />}
        footer={run === null ? undefined : runFooter(run, actions)}
      >
        <div className="flex min-w-0 flex-col gap-4 px-4 py-4 text-[13px] md:px-6">
          {run === null ? (
            <p className="text-muted-foreground">{rail === null ? 'Loading the playbook…' : 'This run is no longer on the rail.'}</p>
          ) : (
            <RunBody projectId={projectId} run={run} details={details} openRecord={openRecord} onOpenStep={setOpenedStep} />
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

const SUBJECT_MAX = 80;

/** The run's subject for the heading: the objective's first line, up to its first sentence, cut at a word when long;
 * the workflow's title when there is no objective. (`run.title` is the workflow's title, so it goes in the pill.) */
function subjectOf(run: Run) {
  const line = run.objective.trim().split('\n')[0]?.trim() ?? '';
  const sentence = line.split(/(?<=[.!?])\s/)[0] ?? '';
  if (sentence === '') return run.title;
  if (sentence.length <= SUBJECT_MAX) return sentence;
  const cut = sentence.slice(0, SUBJECT_MAX);
  const space = cut.lastIndexOf(' ');
  return `${space > 0 ? cut.slice(0, space) : cut}…`;
}

/** `ui_design` → `Ui design`: the workflow's slug as a readable pill, when the run carries no workflow title. */
const workflowWord = (slug: string) => {
  const words = slug.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The step whose route the header shows: the running one, else the latest that ran on a model (at a gate, once done). */
const routedStep = (run: Run) => run.steps.find((step) => step.status === 'running') ?? run.steps.findLast((step) => step.model !== undefined);
const routeOf = (step: Step) => (step.model === undefined ? null : step.runner === undefined ? step.model : `${step.model} · ${step.runner}`);

function RunBadges({ run }: { readonly run: Run }) {
  const style = RUN_STYLE[run.state];
  const now = useNow(run.state === 'running');
  const routed = routedStep(run);
  const route = routed === undefined ? null : routeOf(routed);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Badge variant="outline">{run.title === '' ? workflowWord(run.workflowSlug) : run.title}</Badge>
      <StatusBadge tone={style.tone} icon={false}>{style.word}</StatusBadge>
      <span className="caption text-muted-foreground">{duration((run.state === 'running' ? now : run.updatedAt) - run.createdAt)}</span>
      <span className="caption text-muted-foreground">{run.steps.filter((step) => step.status === 'succeeded').length}/{run.steps.length} steps</span>
      {route !== null && <Badge variant="outline">{route}</Badge>}
    </div>
  );
}

/** The sticky bar: Stop while running, the gate's answers while it waits; none (so the sheet draws no empty footer) after. */
function runFooter(run: Run, actions: PlaybookSlideOverProps['actions']): ReactNode | undefined {
  if (run.state === 'running') return <StopBar runId={run.runId} stop={actions.stop} />;
  if (run.state === 'awaiting_gate') return <GateBar runId={run.runId} steps={run.steps} resolveGate={actions.resolveGate} />;
  return undefined;
}

/** The whole objective in a framed card; a long one folds to a few lines (at a word, never mid-word) and unfolds on ask. */
function ObjectiveCard({ objective }: { readonly objective: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = objective.length > 280;
  return (
    <section aria-label="Objective" className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2.5">
      <h3 className="caption uppercase tracking-wide text-muted-foreground">Objective</h3>
      <p className={`small whitespace-pre-wrap [overflow-wrap:anywhere] ${long && !expanded ? 'line-clamp-4' : ''}`}>{objective}</p>
      {long && <Button variant="ghost" size="sm" className="self-start" onClick={() => setExpanded(!expanded)}>{expanded ? 'Show less' : 'Show all'}</Button>}
    </section>
  );
}

interface RunBodyProps {
  readonly projectId: string;
  readonly run: Run;
  readonly details: RunDetails;
  readonly openRecord: (path: string) => void;
  readonly onOpenStep: (step: Step) => void;
}

function RunBody({ projectId, run, details, openRecord, onOpenStep }: RunBodyProps) {
  const now = useNow(run.steps.some((step) => step.status === 'running'));
  return (
    <>
      {run.objective !== '' && <ObjectiveCard objective={run.objective} />}
      {details.failed && <p className="caption text-muted-foreground">Token and handoff details are unavailable right now.</p>}
      <ol className="flex min-w-0 flex-col" aria-label="Steps">
        {run.steps.map((step, index) => (
          <StepItem key={step.name} step={step} dispatch={details.byStep.get(step.name)} projectId={projectId} number={index + 1} last={index === run.steps.length - 1} now={now} openRecord={openRecord} onOpen={step.sessionId === null ? null : () => onOpenStep(step)} />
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
  readonly last: boolean;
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
function StepItem({ step, projectId, dispatch, number, last, now, openRecord, onOpen }: StepItemProps) {
  const route = routeOf(step);
  return (
    <li className="flex min-w-0 gap-3">
      <div className="flex flex-col items-center">
        <span role="img" aria-label={STEP_WORD[step.status]} className="inline-flex pt-0.5"><StatusIcon tone={STEP_STATUS_TONE[step.status]} /></span>
        {!last && <span aria-hidden="true" className="mt-1 w-px flex-1 bg-border" />}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1 pb-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="small min-w-0 break-words font-medium">{number}. {step.name}</span>
          {route !== null && <Badge variant="outline">{route}</Badge>}
          {step.startedAt !== null && <span className="caption text-muted-foreground">{duration((step.endedAt ?? now) - step.startedAt)}</span>}
          {onOpen !== null && <Button variant="ghost" size="sm" className="ml-auto" onClick={onOpen} aria-label={`Open ${step.name} transcript`}>Transcript</Button>}
        </div>
        {dispatch !== undefined && <StepDispatchDetails projectId={projectId} dispatch={dispatch} />}
        {step.summary !== undefined && step.summary !== '' && <p className="small break-words text-muted-foreground">{step.summary}</p>}
        {step.gateNote !== undefined && <p className="caption break-words text-muted-foreground">Your note: {step.gateNote}</p>}
        {step.artifacts.length > 0 && (
          <ul className="flex min-w-0 flex-col gap-1">
            {step.artifacts.map((artifact) => (
              <li key={artifact.path} className="flex min-w-0 items-center gap-1 rounded-md border border-border bg-card pr-1">
                <div className="min-w-0 flex-1"><RecordRow artifact={artifact} openRecord={null} /></div>
                <Button variant="ghost" size="sm" onClick={() => openRecord(artifact.path)} aria-label={`Open ${artifact.title}`}>Open</Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}
