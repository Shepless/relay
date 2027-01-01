import { OwnerSurface } from './relay/OwnerSurface';
import { recordUrlOf, type RpcOutput, type RunId, type RenderedSurface } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { followLink, prototypeHref } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { AgentTranscriptSlideOver, useNow } from './AgentTranscriptSlideOver';
import { cardDraftStore } from './lead-chat-state';
import { GateBar, StopBar } from './PlaybookGateBar';
import { SegmentedControl } from './relay/SegmentedControl';
import { S1StepTrack } from './StepTrack';
import { stepLabel } from './roadmap-card-model';
import { RunFailure, workflowName, STEP_WORD, TRACK_STATE, RUN_STYLE, LaneList, laneStepOf, liveStepOf, prototypeLabel, stepAgentOf, type PlaybookActions } from './PlaybookRunCard';
import { ChatMarkdown } from './ChatMarkdown';
import { plainTitle, playbookObjective } from './display-subject';
import { Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { StatusIcon } from './relay/Status';
import { ModelBadge } from './relay/StepRunner';
import { Sheet } from './relay/Templates';
import { OpenedRecord } from './records';
import { duration, ModelPill, StepGlyph, TimelineRow, TranscriptButton } from './SliceStepTrack';
import { StepHandoffPill } from './StepHandoffPill';
import { StepTokenBadge } from './StepTokenBadge';
import { RecordRow } from './TurnArtifactsCard';
import { ExitPresence } from '../ui/presence';

type Run = ViewValue<'workRail'>['playbooks'][number];
type Step = Run['steps'][number];
type Dispatch = NonNullable<RpcOutput<'pipeline.runs'>['runs'][number]['steps']>[number];

interface PlaybookSlideOverProps {
  readonly projectId: string;
  readonly runId: RunId | null;
  readonly actions: Pick<PlaybookActions, 'stop' | 'resolveGate' | 'runAgain'>;
  readonly onClose: () => void;
}

const tabs = ['Overview', 'Artifacts', 'Transcript'].map((label) => ({ label, value: label }));

export function PlaybookSlideOver({ runId, ...body }: PlaybookSlideOverProps) {
  return <ExitPresence value={runId}>{(shown) => <PlaybookBody key={shown} runId={shown} {...body} />}</ExitPresence>;
}

function PlaybookBody({ projectId, runId, actions, onClose }: Omit<PlaybookSlideOverProps, 'runId'> & { readonly runId: RunId }) {
  const socket = useTransport();
  const drafts = cardDraftStore(socket);
  const gateKey = `gate:${projectId}:${runId}`;
  const { run, loading } = usePlaybookRun(projectId, runId);
  useEffect(() => {
    if (run !== null && run.state !== 'awaiting_gate') drafts.clearGateNote(gateKey);
  }, [run, drafts, gateKey]);
  const [tab, setTab] = useState('Overview');
  const [openedStep, setOpenedStep] = useState<Step | null>(null);
  const { title, body } = run === null ? { title: 'Playbook', body: '' } : playbookObjective(run.objective, workflowName(run));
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
        breadcrumb={run && <RunMetadata run={run} title={title} />}
        below={run && (
          <div className="shrink-0 border-b border-hairline px-4 pt-0.5 pb-2.5 md:px-6 md:pt-0 md:pb-3">
            <SegmentedControl block size="slim" aria-label="Playbook details" items={tabs} value={tab} onValueChange={setTab} />
          </div>
        )}
        footer={run?.state === 'running' && <StopBar runId={run.runId} stop={actions.stop} />}
      >
        <div className="flex min-w-0 flex-col gap-4 px-4 py-4 text-[13px] md:px-6">
          {run === null ? (
            loading ? <div aria-busy="true" aria-label="Loading playbook"><Skeleton className="shimmer h-20" /></div> : <p className="text-muted-foreground">This run could not be found.</p>
          ) : (
            <>
              <div hidden={tab !== 'Overview'}>
                <Overview projectId={projectId} objective={body} run={run} details={details} actions={actions} draftStore={drafts} draftKey={gateKey}
                  onOpenStep={setOpenedStep} onClose={onClose} />
              </div>
              {tab === 'Artifacts' && <Artifacts run={run} projectId={projectId} />}
              {tab === 'Transcript' && <Transcript projectId={projectId} run={run} details={details} onOpenStep={setOpenedStep} />}
            </>
          )}
        </div>
      </Sheet>
      <AgentTranscriptSlideOver projectId={projectId} agent={watched} onClose={() => setOpenedStep(null)} />
    </>
  );
}

/** The run as the rail lists it; one the rail has dropped (or never listed) is asked for by its id. */
function usePlaybookRun(projectId: string, runId: RunId): { readonly run: Run | null; readonly loading: boolean } {
  const rail = useLastReady(useView({ name: 'workRail', projectId }));
  const listed = rail?.playbooks.find((each) => each.runId === runId);
  // Until the rail arrives, or while it lists the run, this is the rail's own subscription, shared.
  const byId = rail !== null && listed === undefined;
  const named = useLastReady(useView(byId ? { name: 'workRail', projectId, runId } : { name: 'workRail', projectId }))?.run;
  return { run: listed ?? named ?? null, loading: rail === null || (byId && named === undefined) };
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
  const [recordError, setRecordError] = useState<RenderedSurface | null>(null);
  const openRecord = useCallback((path: string) => { setRecordError(null); setRecord(path); }, []);
  const closeRecord = useCallback(() => setRecord(null), []);
  return { record, recordError, setRecordError, openRecord, closeRecord };
}

/** The opened step's transcript agent, following the run as the view patches it; a step that left the run stays as
 * opened, a running attempt read as failed. */
function useWatchedStep(run: Run | null, openedStep: Step | null, title: string) {
  return useMemo(() => {
    if (openedStep === null) return null;
    const live = liveStepOf(run?.steps, openedStep);
    return stepAgentOf(title, live ?? (openedStep.status === 'running' ? { ...openedStep, status: 'failed' } : openedStep));
  }, [openedStep, run, title]);
}

function RunMetadata({ run, title }: { readonly run: Run; readonly title: string }) {
  const style = RUN_STYLE[run.state];
  const workflow = workflowName(run);
  return (
    <span className="mb-2 flex min-w-0 flex-wrap items-center gap-2">
      <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-card px-2 py-1 wrap-anywhere">
        <StepGlyph name={run.workflowSlug} />{title === workflow ? 'Playbook' : workflow}
      </span>
      <span className="inline-flex items-center gap-1"><StatusIcon tone={style.tone} />{style.word}</span>
    </span>
  );
}

const noCards = () => null;

function Objective({ objective }: { readonly objective: string }) {
  if (!objective.trim()) return null;
  return (
    <section aria-label="Objective" className="min-w-0 wrap-anywhere">
      <ChatMarkdown text={objective} streaming={false} renderCard={noCards} />
    </section>
  );
}

interface RunPanelProps {
  readonly run: Run;
  readonly details: RunDetails;
}

function stepTime(step: Step, now: number) {
  if (step.status === 'waiting') return 'Waiting';
  if (step.startedAt === null) return '—';
  return duration((step.endedAt ?? now) - step.startedAt);
}

function Overview({ projectId, run, details, objective, actions, draftStore, draftKey, onOpenStep, onClose }: RunPanelProps & {
  readonly projectId: string;
  readonly onOpenStep: (step: Step) => void;
  readonly onClose: () => void;
  readonly objective: string;
  readonly actions: PlaybookSlideOverProps['actions'];
  readonly draftStore: ReturnType<typeof cardDraftStore>;
  readonly draftKey: string;
}) {
  const now = useNow(run.state === 'running');
  const runAgain = actions.runAgain;
  // A revision can leave the previous dispatch's summary on a reset step or gate.
  const summary = run.steps.findLast((step) =>
    step.type !== 'gate' && (step.status === 'succeeded' || step.status === 'stopped') && step.summary?.trim(),
  )?.summary;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {run.steps.length > 1 && <S1StepTrack steps={run.steps.map((step) => ({
        label: stepLabel(plainTitle(step.name)), state: TRACK_STATE[step.status], duration: stepTime(step, now),
      }))} />}
      {run.state === 'awaiting_gate' && <GateBar runId={run.runId} steps={run.steps} resolveGate={actions.resolveGate} draftStore={draftStore} draftKey={draftKey} />}
      <RunFacts projectId={projectId} run={run} details={details} now={now} onOpenStep={onOpenStep} onClose={onClose} />
      {run.state === 'failed' && <RunFailure scheduled={run.triggerId !== undefined} run={run} title={workflowName(run)} projectId={projectId}
        onRunAgain={runAgain && (() => runAgain(run))} />}
      {summary && <section><h3 className="mb-2 font-semibold">Summary</h3><p className="line-clamp-4 wrap-anywhere text-muted-foreground">{plainTitle(summary)}</p></section>}
      <Objective objective={objective} />
    </div>
  );
}

function RunFacts({ projectId, run, details, now, onOpenStep, onClose }: RunPanelProps & {
  readonly projectId: string;
  readonly now: number;
  readonly onOpenStep: (step: Step) => void;
  readonly onClose: () => void;
}) {
  const ran = (step: Step) => step.lanes !== undefined || step.model !== undefined;
  const latest = run.steps.find((step) => step.status === 'running' && ran(step)) ?? run.steps.findLast(ran);
  const effort = latest && details.byStep.get(latest.name)?.effort;
  const { prototype } = run;
  const elapsed = (run.state === 'running' ? now : run.updatedAt) - run.createdAt;
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 border-b border-hairline pb-4 wrap-anywhere tabular-nums [&>dt]:text-muted-foreground">
      <dt>Workflow</dt><dd>{workflowName(run)}</dd>
      {prototype !== undefined && (
        <>
          <dt>Prototype</dt>
          <dd>
            <a href={prototypeHref(projectId, prototype.sessionId)} onClick={(event) => { followLink(event); if (event.defaultPrevented) onClose(); }} className="inline-flex min-w-0 items-center gap-1 text-primary hover:underline">
              <Icon name="git-branch" size={14} />{prototypeLabel(prototype)}
            </a>
          </dd>
        </>
      )}
      {latest?.lanes !== undefined ? (
        // Full width: a lane row holds the model, its state and its transcript button.
        <>
          <dt className="col-span-2">Models</dt>
          <dd className="col-span-2">
            <LaneList name={latest.name} lanes={latest.lanes} onOpen={(lane) => onOpenStep(laneStepOf(latest, lane))} />
          </dd>
        </>
      ) : latest?.model && (
        <>
          <dt>Model</dt>
          <dd>
            <ModelBadge
              model={latest.model}
              runner={latest.runner ?? undefined}
              effort={effort ?? undefined}
              size={14}
              className="inline-flex min-w-0 items-center gap-1 text-xs"
            />
          </dd>
        </>
      )}
      <dt>Elapsed time</dt><dd>{duration(elapsed)}</dd>
    </dl>
  );
}

function Artifacts({ run, projectId }: { readonly run: Run; readonly projectId: string }) {
  const { record, recordError, setRecordError, openRecord, closeRecord } = useOpenedRecord();
  const recordUrl = useCallback((path: string) => recordUrlOf(projectId, path), [projectId]);
  const files = new Map(run.steps.flatMap((step) => step.artifacts.map((file) => [file.path, file] as const)));
  if (!files.size) return <p className="text-muted-foreground">No saved files yet.</p>;
  return (
    <>
      {['Saved files', 'QA screenshots'].map((heading) => {
        const rows = [...files.values()].filter((file) => (file.type === 'screenshot') === (heading === 'QA screenshots'));
        return rows.length > 0 && (
          <section key={heading} className="flex min-w-0 flex-col gap-1.5">
            <h3 className="font-semibold">{heading}</h3>
            <ul aria-label={heading} className="overflow-hidden rounded-lg border border-hairline bg-card divide-y divide-hairline">
              {rows.map((file) => (
                <li key={file.path} className="min-w-0">
                  <RecordRow artifact={file} recordUrl={recordUrl} openRecord={openRecord} />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {recordError !== null && <OwnerSurface variant="inline" surface={recordError} />}
      {record !== null && <OpenedRecord record={{ path: record, url: recordUrl(record) }} onClose={closeRecord} onFail={setRecordError} />}
    </>
  );
}

function Transcript({ projectId, run, details, onOpenStep }: RunPanelProps & {
  readonly projectId: string;
  readonly onOpenStep: (step: Step) => void;
}) {
  const now = useNow(run.state === 'running');
  return (
    <>
      {details.failed && <p className="caption text-muted-foreground">Token and handoff details are unavailable right now.</p>}
      {!run.steps.some((step) => step.sessionId !== null) && <p className="text-muted-foreground">No step transcripts yet.</p>}
      <ol className="flex min-w-0 flex-col" aria-label="Step transcripts">
        {run.steps.map((step, index) => (
          <StepItem key={step.name} step={step} dispatch={details.byStep.get(step.name)} projectId={projectId} number={index + 1} now={now} onOpen={step.sessionId === null || step.lanes !== undefined ? null : () => onOpenStep(step)} onOpenStep={onOpenStep} />
        ))}
      </ol>
    </>
  );
}

interface StepItemProps {
  readonly step: Step;
  readonly projectId: string;
  readonly dispatch: Dispatch | undefined;
  readonly number: number;
  readonly now: number;
  readonly onOpen: (() => void) | null;
  readonly onOpenStep: (step: Step) => void;
}

/** A step's latest dispatch: its token spend, and the handoff it passed on when one was kept. */
function StepDispatchDetails({ projectId, dispatch }: { readonly projectId: string; readonly dispatch: Dispatch }) {
  return (
    <>
      <StepTokenBadge step={dispatch} className="self-start" />
      {dispatch.handoff != null && dispatch.dispatchId != null && <StepHandoffPill projectId={projectId} dispatchId={dispatch.dispatchId} handoff={dispatch.handoff} />}
    </>
  );
}

/** One step on the vertical stepper: status icon on the connector line, name, route pill, time, and what it said. */
function StepItem({ step, projectId, dispatch, number, now, onOpen, onOpenStep }: StepItemProps) {
  return (
    <TimelineRow name={step.name} status={step.status} label={STEP_WORD[step.status]}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <StepGlyph name={step.name} />
        <span className="small min-w-0 wrap-anywhere font-medium">{number}. {stepLabel(plainTitle(step.name))}</span>
        {step.model !== undefined && <ModelPill model={step.model} runner={step.runner} />}
        {step.startedAt !== null && <span className="caption text-muted-foreground">{stepTime(step, now)}</span>}
        {onOpen !== null && <TranscriptButton name={stepLabel(step.name)} onOpen={onOpen} />}
      </div>
      {step.lanes !== undefined && <LaneList name={step.name} lanes={step.lanes} onOpen={(lane) => onOpenStep(laneStepOf(step, lane))} />}
      {dispatch !== undefined && <StepDispatchDetails projectId={projectId} dispatch={dispatch} />}
      {step.status !== 'failed' && step.summary !== undefined && step.summary !== '' && <p className="small break-words text-muted-foreground">{plainTitle(step.summary)}</p>}
      {step.gateNote !== undefined && <p className="caption break-words text-muted-foreground">Your note: {step.gateNote}</p>}
    </TimelineRow>
  );
}
