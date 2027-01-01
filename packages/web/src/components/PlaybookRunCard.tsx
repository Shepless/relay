import { OwnerSurface } from './relay/OwnerSurface';
import { parseSurfaceDetails, renderSurface, type RpcOutput, type RunId, type TriggerId } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { projectHref } from '../layouts/nav';
import { describeSurface } from '../transport/error';
import type { ViewValue } from '../transport/ws';
import { CardDraftStore } from './card-draft-store';
import { formatElapsed } from './update-splash-state';
import { stepLabel } from './roadmap-card-model';
import { S1StepTrack, StepNode } from './StepTrack';
import { Textarea } from '../ui/textarea';
import type { PlaybookLane, PlaybookRun, PlaybookStep } from './chat-exchanges';
import { CardStatus, CardActions, InlineCard } from './InlineCard';
import { plainTitle, remainingMarkdown } from './display-subject';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { formatEffortName, ModelBadge, StepRunner } from './relay/StepRunner';
import type { StatusTone } from './relay/Status';
import { RecordRow } from './TurnArtifactsCard';

/** The owner's answer to a gate: approve it (with an optional steering note), stop the run, or `revise`: send the step before the gate back with the note as feedback. */
export type ResolveGate = (runId: RunId, approve: boolean, note?: string, revise?: boolean) => Promise<unknown>;

/** The `pipeline.resolve` input for an answer to a gate; `revise` and `note` ride along only when given, so approve and stop keep their plain shape. */
export const playbookGateInput = (runId: RunId, approve: boolean, note?: string, revise?: boolean) =>
  ({ of: 'playbookGate' as const, runId, approve, ...(note === undefined ? {} : { note }), ...(revise ? { revise: true } : {}) });

/** What a playbook card does, given by the screen that knows the project; a feed without them only shows the run. */
export interface PlaybookActions {
  readonly projectId?: string;
  readonly runAgain?: (run: { runId: RunId; triggerId?: TriggerId | null }) => Promise<unknown>;
  /** Stops the run (`pipeline.stop` `run`). */
  readonly stop: (runId: RunId) => Promise<unknown>;
  /** Answers the approval request (`pipeline.resolve` `playbookGate`): approve to carry on (the note steers the steps after it), redo the step before the gate, or stop the run. */
  readonly resolveGate: ResolveGate;
  /** Opens a step's transcript (a step that has a session). */
  readonly openStep: (run: PlaybookRun, step: PlaybookStep) => void;
}

interface PlaybookRunCardProps {
  readonly run: PlaybookRun;
  readonly actions: PlaybookActions | null;
  /** The file route's URL for a kept record, used for live image thumbnails. */
  readonly recordUrl?: ((path: string) => string) | undefined;
  /** Opens a kept report, design or screenshot in the viewer; null where records cannot be opened. */
  readonly openRecord: ((path: string) => void) | null;
  /** Persists the approval note across chat switches, navigation, and virtualized unmounts. */
  readonly draftStore?: CardDraftStore;
  readonly draftKey?: string;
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

/** Ticks once a second while the run has started, so elapsed times stay live; null before any step started. */
function useNow(start: number | null | undefined) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (start == null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [start]);
  return now;
}

function RunProgress({ run, actions, recordUrl, openRecord, attachments }: PlaybookRunCardProps & { attachments: string }) {
  const running = run.state === 'running';
  const prompt = running ? '' : objectiveOf(run);
  const start = running ? run.steps.find(step => step.startedAt !== null)?.startedAt : null;
  const now = useNow(start);
  const [only] = run.steps.length === 1 ? run.steps : [];
  if (only) return <SingleStepRun run={run} step={only} actions={actions} recordUrl={recordUrl} openRecord={openRecord} now={now} />;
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
        <summary className="caption flex min-h-7 cursor-pointer list-none items-center gap-1 text-muted-foreground touch-target">
          <Icon name="chevron-right" size={14} className="group-open:rotate-90" />
          <RunRoute run={run} attachments={attachments} />
          {start != null && <> · <span className="shrink-0 tabular-nums">{formatElapsed(now - start)}</span></>}
        </summary>
        <RunDetails run={run} actions={actions} recordUrl={recordUrl} openRecord={openRecord} track />
      </details>
      {running && actions !== null && <StopRun runId={run.runId} stop={actions.stop} />}
    </div>
    <ActiveLanes run={run} actions={actions} />
  </>;
}

/** A one-step run flat: the step and its route on one row (the step's own node is the run's only indicator), then what it kept and how to reach or stop it. */
function SingleStepRun({ run, step, actions, recordUrl, openRecord, now }: PlaybookRunCardProps & { step: PlaybookStep; now: number }) {
  const objective = objectiveOf(run);
  const elapsed = step.startedAt !== null && run.state === 'running' ? formatElapsed(now - step.startedAt) : null;
  const open = actions !== null && step.sessionId !== null && step.lanes === undefined ? () => actions.openStep(run, step) : null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="caption flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-muted-foreground">
        <span className="flex min-w-0 items-center gap-2">
          <StepNode state={TRACK_STATE[step.status]} label={STEP_WORD[step.status]} />
          <span className="truncate font-medium text-foreground">{stepLabel(step.name)}</span>
        </span>
        <span className="flex min-w-0 shrink-0 items-center gap-1"><StepRoute step={step} elapsed={elapsed} /></span>
      </div>
      {objective !== '' && <p className="small break-words text-muted-foreground">{objective}</p>}
      <StepLanes run={run} step={step} actions={actions} />
      <StepKept step={step} recordUrl={recordUrl} openRecord={openRecord} />
      {run.state === 'running' && actions !== null
        ? <StopRun runId={run.runId} stop={actions.stop} lead={open && <OpenAgent onOpen={open} />} />
        : open && <CardActions><OpenAgent onOpen={open} /></CardActions>}
    </div>
  );
}

/** `model · effort · elapsed`, whichever the step has. */
function StepRoute({ step: { runner, model, effort }, elapsed }: { readonly step: PlaybookStep; readonly elapsed: string | null }) {
  return <>
    {model ? <ModelBadge model={model} runner={runner} effort={effort} size={14} className="inline-flex min-w-0 items-center gap-1 text-xs" /> : effort && <span>{formatEffortName(effort)}</span>}
    {elapsed && <>{(model || effort) && ' · '}<span className="tabular-nums">{elapsed}</span></>}
  </>;
}

function OpenAgent({ onOpen }: { readonly onOpen: () => void }) {
  return <Button size="sm" variant="ghost" onClick={onOpen}>Open agent →</Button>;
}

export function RunFailure({ run, title, projectId, onRunAgain, disabled = false, scheduled = false }: {
  run: Pick<PlaybookRun, 'error' | 'steps' | 'cause'>;
  title: string;
  projectId: string | undefined;
  onRunAgain: (() => unknown) | undefined;
  disabled?: boolean;
  scheduled?: boolean;
}) {
  const { sentence, details, highlights } = parseSurfaceDetails(run.error ?? '');
  const detail = details ?? sentence;
  const failed = run.steps.find(step => step.status === 'failed');
  const { cause } = run;
  return <OwnerSurface
    {...(projectId && { projectId })}
    surface={{
      code: scheduled && !cause ? 'trigger.failed' : 'playbook.failed',
      params: { trigger: title, playbook: title, ...(failed && { step: stepLabel(failed.name) }), ...(cause && { cause }) },
      highlights, detail,
    }}
    actionsDisabled={disabled}
    onRunAgain={onRunAgain}
  />;
}

function FailedPlaybook({ title, ...props }: PlaybookRunCardProps & { title: string }) {
  const { run, actions } = props;
  const runAgain = actions?.runAgain;
  return <div className="flex min-w-0 flex-col gap-2">
    <RunFailure run={run} title={title} projectId={actions?.projectId} scheduled={run.initiatedBy === 'trigger'}
      onRunAgain={runAgain && (() => runAgain(run))} />
    <RunDetails {...props} />
  </div>;
}

function attachmentCount(count: number) {
  return count ? ` · ${count} attachment${count === 1 ? '' : 's'}` : '';
}

export function PlaybookRunCard(props: PlaybookRunCardProps) {
  const { run, actions, draftStore, draftKey } = props;
  const title = workflowName(run);
  const waiting = run.state === 'awaiting_gate';
  const gateKey = draftKey ?? `gate:${run.runId}`;
  useEffect(() => {
    if (!waiting && draftStore !== undefined) draftStore.clearGateNote(gateKey);
  }, [waiting, draftStore, gateKey]);
  const style = RUN_STYLE[run.state];
  const count = run.steps.reduce((total, step) => total + step.artifacts.length, 0);
  const attachments = attachmentCount(count);
  if (run.state === 'failed') return <FailedPlaybook {...props} title={title} />;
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
      <RunProgress {...props} attachments={attachments} />
      {waiting && actions !== null && <GateControl compact runId={run.runId} steps={run.steps} resolveGate={actions.resolveGate} draftStore={draftStore} draftKey={gateKey} />}
    </InlineCard>
  );
}

/** A step's models, each opening its own transcript; nothing for a single-model step. */
function StepLanes({ run, step, actions }: { readonly run: PlaybookRun; readonly step: PlaybookStep; readonly actions: PlaybookRunCardProps['actions'] }) {
  if (step.lanes === undefined) return null;
  return <LaneList name={step.name} lanes={step.lanes} onOpen={actions === null ? null : (lane) => actions.openStep(run, laneStepOf(step, lane))} />;
}

function ActiveLanes({ run, actions }: { readonly run: PlaybookRun; readonly actions: PlaybookRunCardProps['actions'] }) {
  const active = run.state === 'running' ? run.steps.find((step) => step.status === 'running') : undefined;
  return active ? <StepLanes run={run} step={active} actions={actions} /> : null;
}

function RunRoute({ run, attachments }: { run: PlaybookRun; attachments: string }) {
  const active = run.steps.find((step) => step.status === 'running');
  if (active?.lanes !== undefined && active.lanes.length > 1) return <span className="truncate">{active.lanes.length} models{attachments}</span>;
  if (!active?.model) return <span className="truncate">{stepLabel(run.workflowSlug)}{attachments}</span>;
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <StepRunner stepType={active.type} model={active.model} runner={active.runner} effort={active.effort} size={14} className="inline-flex min-w-0 items-center gap-1" />
      {attachments && <span className="shrink-0">{attachments}</span>}
    </span>
  );
}

export function workflowName(run: Pick<PlaybookRun, 'title' | 'workflowSlug'>) {
  return run.title === run.workflowSlug ? stepLabel(run.workflowSlug) : plainTitle(run.title) || stepLabel(run.workflowSlug);
}

const objectiveOf = (run: PlaybookRun) => plainTitle(remainingMarkdown(run.objective, workflowName(run)));

/** What a step kept: the owner's note at its gate, and its artifacts. */
function StepKept({ step, recordUrl, openRecord }: { readonly step: PlaybookStep; readonly recordUrl: PlaybookRunCardProps['recordUrl']; readonly openRecord: PlaybookRunCardProps['openRecord'] }) {
  return (
    <>
      {step.gateNote !== undefined && <p className="caption break-words text-muted-foreground">Your note: {step.gateNote}</p>}
      {step.artifacts.length > 0 && (
        <ul aria-label="Saved files" className="overflow-hidden rounded-lg border border-hairline bg-background/50 divide-y divide-hairline">
          {step.artifacts.map((artifact, index) => (
            <li key={`${artifact.path}:${index}`} className="min-w-0">
              <RecordRow artifact={artifact} recordUrl={recordUrl} openRecord={openRecord} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** `track`: the run's step track already spins for the active step, so its row here does not spin a second time. */
function RunDetails({ run, actions, recordUrl, openRecord, track = false }: PlaybookRunCardProps & { readonly track?: boolean }) {
  const objective = run.state === 'awaiting_gate' ? '' : objectiveOf(run);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {objective !== '' && <p className="small break-words text-muted-foreground">{objective}</p>}
      <ol className="-mx-2 flex min-w-0 flex-col gap-0.5" aria-label="Steps">
        {run.steps.map((step) => (
          <li key={step.name} className="min-w-0">
            <StepRow step={step} quiet={track} onOpen={actions !== null && step.sessionId !== null && step.lanes === undefined ? () => actions.openStep(run, step) : null} />
            {!(run.state === 'running' && step.status === 'running') && <StepLanes run={run} step={step} actions={actions} />}
            <div className="flex min-w-0 flex-col gap-1 pl-4">
              <StepKept step={step} recordUrl={recordUrl} openRecord={openRecord} />
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

const LANE_WORD: Readonly<Record<PlaybookLane['state'], string>> = {
  running: 'Running', succeeded: 'Succeeded', failed: 'Failed', interrupted: 'Interrupted', revised: 'Replaced',
};
const LANE_STEP_STATUS: Readonly<Record<PlaybookLane['state'], PlaybookStep['status']>> = {
  running: 'running', succeeded: 'succeeded', failed: 'failed', interrupted: 'stopped', revised: 'succeeded',
};

/** A lane as a step of its own, so the step's transcript opener opens that model's session, not the step's latest. */
export const laneStepOf = <S extends Pick<PlaybookStep, 'status' | 'sessionId' | 'runner' | 'model'>>(step: S, lane: Pick<PlaybookLane, 'state' | 'sessionId' | 'runner' | 'model'>): S => ({
  ...step, sessionId: lane.sessionId, status: LANE_STEP_STATUS[lane.state], runner: lane.runner, model: lane.model,
});

type LaneShape = Pick<PlaybookLane, 'state' | 'sessionId' | 'runner' | 'model'>;
type LiveStepShape = Pick<PlaybookStep, 'name' | 'status' | 'sessionId' | 'runner' | 'model'> & { readonly lanes?: readonly LaneShape[] };

/** The live step an opened transcript follows: one of the step's lanes when the opened session is a lane's (each lane is
 * its own session), else the step itself while its latest session is still the opened one. */
export function liveStepOf<S extends LiveStepShape>(steps: readonly S[] | undefined, opened: Pick<PlaybookStep, 'name' | 'sessionId'>): S | undefined {
  const step = steps?.find((each) => each.name === opened.name);
  if (step === undefined) return undefined;
  const lane = step.lanes?.find((each) => each.sessionId === opened.sessionId);
  if (lane !== undefined) return laneStepOf(step, lane);
  return step.sessionId === opened.sessionId ? step : undefined;
}

type PlaybookPrototype = NonNullable<ViewValue<'workRail'>['playbooks'][number]['prototype']>;
export const prototypeLabel = (prototype: PlaybookPrototype) => plainTitle(prototype.title) || prototype.branch || 'Prototype';
export const prototypeHref = (projectId: string, { sessionId }: PlaybookPrototype) => projectHref(projectId, 'work', { view: 'worktrees', worktree: sessionId });

/** The models a step ran side by side, one row each; a lane with a session opens its own transcript. */
export function LaneList({ name, lanes, onOpen }: { readonly name: string; readonly lanes: readonly PlaybookLane[]; readonly onOpen: ((lane: PlaybookLane) => void) | null }) {
  return (
    <ul aria-label={`${stepLabel(name)} models`} className="flex min-w-0 flex-col gap-0.5 pl-4">
      {lanes.map((lane) => (
        <li key={lane.lane} className="flex min-h-7 min-w-0 items-center gap-2">
          {lane.model === undefined ? <span className="small">Model {lane.lane + 1}</span> : <ModelBadge model={lane.model} runner={lane.runner} size={14} className="inline-flex min-w-0 items-center gap-1 text-xs" />}
          <span className="caption text-muted-foreground">{LANE_WORD[lane.state]}</span>
          {onOpen !== null && lane.sessionId !== null && (
            <Button size="sm" variant="ghost" className="ml-auto shrink-0 px-1 text-xs text-primary" iconRight="arrow-right" aria-label={`Open ${lane.model ?? `model ${lane.lane + 1}`} transcript for ${stepLabel(name)}`} onClick={() => onOpen(lane)}>Transcript</Button>
          )}
        </li>
      ))}
    </ul>
  );
}

const ROW = 'flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left md:min-h-7';

/** A step: how it stands, its name and kind; it opens its transcript once it has one. `quiet` leaves a running step's spinner to a step track elsewhere on the card and says so in words instead. */
export function StepRow({ step, onOpen, quiet = false }: { readonly step: PlaybookStep; readonly onOpen: (() => void) | null; readonly quiet?: boolean }) {
  const hushed = quiet && step.status === 'running';
  const body = (
    <>
      {hushed ? <span className="size-4 shrink-0" /> : <StepNode state={TRACK_STATE[step.status]} label={STEP_WORD[step.status]} />}
      <span className="small min-w-0 flex-1 truncate" title={stepLabel(step.name)}>
        {stepLabel(step.name)}
      </span>
      <span className="caption shrink-0 text-muted-foreground">{STEP_WORD[step.status]}</span>
    </>
  );
  if (onOpen === null) return <div className={ROW}>{body}</div>;
  return (
    <Button variant="ghost" className={`${ROW} h-auto cursor-pointer justify-start font-normal`} onClick={onOpen} aria-label={`Open ${stepLabel(step.name)} transcript`}>
      {body}
      <Icon name="chevron-right" className="text-muted-foreground" />
    </Button>
  );
}

/** One ask at a time: busy while it is out, and why it failed if it did. The card itself shows the outcome once the engine rewrites it. */
export function useAsk() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ surface: ReturnType<typeof describeSurface>; retry: () => void } | null>(null);
  const ask = (send: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    send().then(
      () => setBusy(false),
      (failure: unknown) => {
        setBusy(false);
        setError({ surface: describeSurface(failure), retry: () => ask(send) });
      },
    );
  };
  return { busy, error, ask };
}

/** Stop, disabled while asked; why it failed if it did. The card itself shows the run stopped once the engine says so. */
function StopRun({ runId, stop, lead }: { readonly runId: RunId; readonly stop: PlaybookActions['stop']; readonly lead?: ReactNode }) {
  const { busy, error, ask } = useAsk();
  return (
    <CardActions>
      {lead}
      <Button size="sm" icon="square" disabled={busy} onClick={() => ask(() => stop(runId))}>
        {busy ? 'Stopping…' : 'Stop'}
      </Button>
      {error !== null && <OwnerSurface variant="inline" surface={error.surface} onRetry={error.retry} />}
    </CardActions>
  );
}

/** The step an owner can send back at the gate the run waits at: the last non-gate step before it, as the engine picks it; null when none precedes it. */
const redoStepOf = (steps: readonly { readonly name: string; readonly type: string; readonly status: string }[]): string | null => {
  const gateAt = steps.findIndex((step) => step.type === 'gate' && step.status === 'waiting');
  const previous = gateAt < 0 ? null : steps.slice(0, gateAt).findLast(step => step.type !== 'gate');
  return previous ? stepLabel(previous.name) : null;
};

function useGateNote(runId: RunId, draftStore: CardDraftStore | undefined, draftKey: string | undefined) {
  const localStore = useRef<CardDraftStore | null>(null);
  if (draftStore === undefined && localStore.current === null) localStore.current = new CardDraftStore();
  const store = draftStore ?? (localStore.current as CardDraftStore);
  const key = draftKey ?? `gate:${runId}`;
  const getNote = useCallback(() => store.getGateNote(key), [store, key]);
  const note = useSyncExternalStore(store.subscribe, getNote);
  return { note, setNote: (value: string) => store.setGateNote(key, value) };
}

function approvalSurface(canRevise: boolean) {
  const gate = renderSurface({ code: 'playbook.awaiting_gate' });
  return canRevise ? gate : { ...gate, actions: gate.actions.filter(action => action.kind !== 'request_changes') };
}

/** Approval can steer later steps. Requesting changes requires feedback for the previous step. */
export function GateControl({
  runId,
  steps,
  resolveGate,
  compact = false,
  draftStore,
  draftKey,
}: {
  readonly compact?: boolean;
  readonly runId: RunId;
  readonly steps: Parameters<typeof redoStepOf>[0];
  readonly resolveGate: ResolveGate;
  readonly draftStore?: CardDraftStore | undefined;
  readonly draftKey?: string | undefined;
}) {
  const { note, setNote } = useGateNote(runId, draftStore, draftKey);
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
  const problem = needsNote && redoStep !== null ? `Say what ${redoStep} should change, then redo it.` : null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Textarea
        className={compact ? 'min-h-10' : undefined}
        aria-label="Note for the next steps"
        placeholder={redoStep === null ? 'Optional note for the next steps' : `Optional to approve. Required to redo ${redoStep}.`}
        value={note}
        disabled={busy}
        onChange={(event) => { setNote(event.target.value); setNeedsNote(false); }}
      />
      <OwnerSurface variant="inline"
        surface={approvalSurface(redoStep !== null)}
        actionsDisabled={busy}
        onApprove={() => answer(true)}
        onRequestChanges={redo}
      />
      <CardActions>
        <Button variant="ghost" className="text-destructive" size="sm" icon="square" disabled={busy} onClick={() => answer(false)}>
          Stop
        </Button>
      </CardActions>
      {error && <OwnerSurface variant="inline" surface={error.surface} onRetry={error.retry} />}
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
  return { sessionId: step.sessionId, agent: step.name, title: `${title} · ${stepLabel(step.name)}`, kind: 'worker', state, startedAt: step.startedAt ?? 0, endedAt: state === 'running' ? null : step.endedAt };
}
