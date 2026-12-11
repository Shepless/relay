import { recordUrlOf, type RpcOutput, type RunId } from '@relay-v3/contract';
import { Play } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTransport } from '../transport/react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { RelayLoader } from '../ui/relay-logo';
import { Skeleton } from '../ui/skeleton';
import { StatusBadge } from '../ui/status-badge';
import { StatusDot, type StatusTone } from '../ui/status-dot';
import { Switch } from '../ui/switch';
import { WorkTypeIcon } from '../ui/work-type-badge';
import { AgentTranscriptSlideOver, useNow } from './AgentTranscriptSlideOver';
import { ChatMarkdown } from './ChatMarkdown';
import { CostSourceBadge, costText } from './efficiency/CostSourceBadge';
import { FileCard } from './FileCard';
import { GateControl, RUN_STYLE, StepRow, StopRun, stepAgentOf, type ResolveGate } from './PlaybookRunCard';
import { duration } from './SliceStepTrack';
import { describeCron } from './trigger-schedule';
import { EVENT_LABEL, type Trigger } from './TriggerSheet';
import { messageOf } from '../transport/error';

type TriggerRun = RpcOutput<'triggers.runs'>['runs'][number];
type RunStep = TriggerRun['steps'][number];

/** How many of a trigger's runs the history shows: the newest, enough to compare without paging. */
const RUNS_SHOWN = 10;

const utcText = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const cooldownText = (ms: number): string => (ms === 0 ? 'No cooldown' : `Cooldown ${duration(ms)}`);
const renderNoCard = () => null;

/** A trigger's last run as the tone its list row and header show; never run reads as planned. */
export const lastRunTone = (trigger: Trigger): StatusTone => (trigger.lastRunStatus === null ? 'planned' : RUN_STYLE[trigger.lastRunStatus].tone);

/** What fires a trigger, in words: its schedule or its event. */
export const firesText = (trigger: Trigger): string => (trigger.eventKind === null ? describeCron(trigger.cron ?? '') : EVENT_LABEL[trigger.eventKind]);

/** The unread cue: a small dot in the primary colour, named for assistive tech. */
export function UnreadDot() {
  return <span role="img" aria-label="Unread" className="inline-block size-1.5 shrink-0 rounded-full bg-primary" />;
}

/**
 * The trigger's newest runs, read on mount and again whenever its last run changes or ends (the `triggers` view says so),
 * or on `reload`. A failed read keeps the runs last shown beside its error; only the latest read's answer is kept.
 */
function useTriggerRuns(projectId: string, trigger: Trigger) {
  const socket = useTransport();
  const [runs, setRuns] = useState<readonly TriggerRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  const { triggerId, lastRunId, lastRunStatus } = trigger;
  useEffect(() => {
    let current = true;
    setError(null);
    socket.call('triggers.runs', { triggerId, limit: RUNS_SHOWN }, projectId).then(
      (out) => current && setRuns(out.runs),
      (failure: unknown) => current && setError(messageOf(failure)),
    );
    return () => {
      current = false;
    };
  }, [socket, projectId, triggerId, lastRunId, lastRunStatus, asked]);
  const reload = useCallback(() => setAsked((count) => count + 1), []);
  return { runs, error, reload };
}

/**
 * Marks the trigger read while its output is shown and unread: once per run it last started, so a failed or answered
 * call is never repeated by a re-render; a failure offers a retry.
 */
function useMarkRead(projectId: string, trigger: Trigger) {
  const socket = useTransport();
  const marked = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { triggerId, unread } = trigger;
  const key = `${triggerId}:${trigger.lastRunId ?? ''}`;
  const mark = useCallback(() => {
    marked.current = key;
    setError(null);
    socket.call('triggers.markRead', { triggerId }, projectId).catch((failure: unknown) => setError(messageOf(failure)));
  }, [socket, projectId, triggerId, key]);
  useEffect(() => {
    if (unread && marked.current !== key) mark();
  }, [unread, key, mark]);
  return { error, retry: mark };
}

/** Run now and the two-step Delete: what is busy, and why the last one failed. */
function useTriggerActions(projectId: string, trigger: Trigger, ran: () => void) {
  const socket = useTransport();
  const [busy, setBusy] = useState<'run' | 'remove' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const call = (what: 'run' | 'remove', send: () => Promise<unknown>, failed: string, done: () => void) => {
    setBusy(what);
    setError(null);
    send().then(
      () => {
        setBusy(null);
        done();
      },
      (failure: unknown) => {
        setBusy(null);
        setError(`${failed}: ${messageOf(failure)}`);
      },
    );
  };
  const { triggerId } = trigger;
  return {
    busy, confirming, error,
    runNow: () => call('run', () => socket.call('triggers.test', { triggerId }, projectId), 'Not started', ran),
    // the view drops a removed trigger and the screen moves on; until then its buttons stay disabled
    remove: () => call('remove', () => socket.call('triggers.remove', { triggerId }, projectId), 'Not deleted', () => setConfirming(false)),
    confirm: setConfirming,
  };
}

interface TriggerOutputPaneProps {
  readonly projectId: string;
  readonly trigger: Trigger;
  /** The trigger's shown title: its name, else its workflow's title. */
  readonly title: string;
  readonly workflowTitle: string;
  /** Its Enable switch is being changed. */
  readonly toggling: boolean;
  readonly onToggle: (enabled: boolean) => void;
  readonly onEdit: () => void;
}

/**
 * One trigger's detail: what it is and its actions, then the output of its runs: the newest runs to pick from, and the
 * picked run's report inline, its kept files, and its steps (each opening its transcript), with Stop while it runs.
 * Seeing its output marks the trigger read. Mount it per trigger (`key`), so nothing of another trigger's lingers.
 */
export function TriggerOutputPane({ projectId, trigger, title, workflowTitle, toggling, onToggle, onEdit }: TriggerOutputPaneProps) {
  const history = useTriggerRuns(projectId, trigger);
  const read = useMarkRead(projectId, trigger);
  const actions = useTriggerActions(projectId, trigger, history.reload);
  const [picked, setPicked] = useState<{ readonly lastRunId: RunId | null; readonly runId: RunId } | null>(null);
  // a pick holds until the trigger starts another run, which then shows
  const selected = history.runs?.find((run) => picked?.lastRunId === trigger.lastRunId && run.runId === picked.runId) ?? history.runs?.[0] ?? null;
  return (
    <section aria-label={title} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
      <header className="flex min-w-0 flex-col gap-3 border-b p-4">
        <div className="flex min-w-0 items-center gap-3">
          <WorkTypeIcon slug={trigger.workflowSlug} kind="thinking" title={workflowTitle} size="md" />
          <h2 className="min-w-0 flex-1 truncate text-base font-semibold" title={title}>{title}</h2>
          <StatusBadge tone={trigger.enabled ? 'completed' : 'archived'}>{trigger.enabled ? 'Enabled' : 'Paused'}</StatusBadge>
          <Switch aria-label={`Enable ${title}`} checked={trigger.enabled} disabled={toggling} onCheckedChange={onToggle} />
        </div>
        <TriggerFacts trigger={trigger} workflowTitle={workflowTitle} />
        <p className="text-sm break-words text-muted-foreground">{trigger.objective}</p>
        <TriggerActions actions={actions} onEdit={onEdit} />
        {read.error !== null && <Failure text={`Could not mark it read: ${read.error}`} onRetry={read.retry} />}
      </header>
      <RunHistory projectId={projectId} title={title} history={history} selected={selected} onPick={(runId) => setPicked({ lastRunId: trigger.lastRunId, runId })} />
    </section>
  );
}

/** What fires the trigger, when it next will, its cooldown, and its workflow where its name hides it. */
function TriggerFacts({ trigger, workflowTitle }: { readonly trigger: Trigger; readonly workflowTitle: string }) {
  return (
    <p className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span className="min-w-0 break-words">{firesText(trigger)}{trigger.cron !== null && <> · <code className="font-mono">{trigger.cron}</code></>}</span>
      {trigger.nextFireAt !== null && <span>Next {utcText(trigger.nextFireAt)}</span>}
      <span>{cooldownText(trigger.cooldownMs)}</span>
      {trigger.name !== '' && <span className="min-w-0 truncate">{workflowTitle}</span>}
    </p>
  );
}

/** Run now, Edit and Delete (asked once more before it is sent), and why the last one failed. */
function TriggerActions({ actions, onEdit }: { readonly actions: ReturnType<typeof useTriggerActions>; readonly onEdit: () => void }) {
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {actions.confirming ? (
          <>
            <Button size="sm" variant="ghost" onClick={() => actions.confirm(false)}>Keep</Button>
            <Button size="sm" variant="destructive" disabled={actions.busy !== null} onClick={actions.remove}>Confirm delete</Button>
          </>
        ) : (
          <>
            <Button size="sm" disabled={actions.busy !== null} onClick={actions.runNow}>
              <Play />
              {actions.busy === 'run' ? 'Starting…' : 'Run now'}
            </Button>
            <Button size="sm" variant="outline" onClick={onEdit}>Edit</Button>
            <Button size="sm" variant="ghost" className="text-destructive" disabled={actions.busy !== null} onClick={() => actions.confirm(true)}>Delete</Button>
          </>
        )}
      </div>
      {actions.error !== null && <p role="alert" className="text-sm break-words text-destructive">{actions.error}</p>}
    </>
  );
}

/** A failed read, and Retry. */
function Failure({ text, onRetry }: { readonly text: string; readonly onRetry: () => void }) {
  return (
    <div role="alert" className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-destructive">
      <span className="min-w-0 flex-1 break-words">{text}</span>
      <Button size="sm" variant="outline" onClick={onRetry}>Retry</Button>
    </div>
  );
}

interface RunHistoryProps {
  readonly projectId: string;
  readonly title: string;
  readonly history: ReturnType<typeof useTriggerRuns>;
  readonly selected: TriggerRun | null;
  readonly onPick: (runId: RunId) => void;
}

/** The newest runs to pick from, beside the picked run's output; or what stands in their place. */
function RunHistory({ projectId, title, history, selected, onPick }: RunHistoryProps) {
  const { runs, error, reload } = history;
  const failed = error !== null && <Failure text={`Could not read its runs: ${error}`} onRetry={reload} />;
  if (runs === null) {
    return <div className="flex min-w-0 flex-col gap-3 p-4">{failed || <><Skeleton className="h-12 w-full" /><Skeleton className="h-40 w-full" /></>}</div>;
  }
  if (runs.length === 0) return <div className="flex min-w-0 flex-col gap-3 p-4">{failed}<p className="text-sm text-muted-foreground">No runs yet. Run it now, or wait for it to fire.</p></div>;
  return (
    <div className="grid min-w-0 gap-4 p-4 xl:grid-cols-[15rem_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-col gap-2">
        {failed}
        <ul aria-label="Runs" className="flex min-w-0 flex-col gap-1">
          {runs.map((run) => <RunPill key={run.runId} run={run} selected={run.runId === selected?.runId} onPick={() => onPick(run.runId)} />)}
        </ul>
      </div>
      {selected !== null && <RunOutput key={selected.runId} projectId={projectId} title={title} run={selected} />}
    </div>
  );
}

/** How long a run took, or has taken so far while it runs. */
function RunDuration({ run }: { readonly run: TriggerRun }) {
  const now = useNow(run.endedAt === null);
  return <span className="tabular-nums">{duration(run.durationMs ?? (run.endedAt ?? now) - run.createdAt)}</span>;
}

function RunPill({ run, selected, onPick }: { readonly run: TriggerRun; readonly selected: boolean; readonly onPick: () => void }) {
  const style = RUN_STYLE[run.state];
  return (
    <li className="min-w-0">
      <Button variant="ghost" aria-pressed={selected} className={cn('h-auto w-full min-w-0 justify-start gap-2.5 px-2.5 py-2 text-left font-normal', selected && 'bg-primary/14 hover:bg-primary/14')} onClick={onPick}>
        <StatusDot tone={style.tone} label={style.word} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cn('truncate text-sm', run.unread && 'font-semibold')}>{when(run.createdAt)}</span>
          <span className="flex min-w-0 gap-2 text-xs text-muted-foreground">
            <RunDuration run={run} />
            <span className="truncate">{costText(run.costUsd, run.costSource)}</span>
          </span>
        </span>
        {run.unread && <UnreadDot />}
      </Button>
    </li>
  );
}

/** What a run kept to open: its report first, then each step's reports and designs, each once. */
const filesOf = (run: TriggerRun): string[] => [...new Set([...(run.reportPath === null ? [] : [run.reportPath]), ...run.steps.flatMap((step) => step.artifacts.map((artifact) => artifact.path))])];

/** A run's output: how it stands, its report (or its last step's summary), its files and its steps. */
function RunOutput({ projectId, title, run }: { readonly projectId: string; readonly title: string; readonly run: TriggerRun }) {
  const socket = useTransport();
  const [opened, setOpened] = useState<RunStep | null>(null);
  const running = run.state === 'running';
  const waiting = run.state === 'awaiting_gate';
  const style = RUN_STYLE[run.state];
  const recordUrl = useCallback((path: string) => recordUrlOf(projectId, path), [projectId]);
  const stop = useCallback((runId: RunId) => socket.call('pipeline.stop', { target: 'run', runId }, projectId), [socket, projectId]);
  const resolveGate = useCallback<ResolveGate>(
    (runId, approve, note) => socket.call('pipeline.resolve', { of: 'playbookGate', runId, approve, ...(note === undefined ? {} : { note }) }, projectId),
    [socket, projectId],
  );
  // the step shown follows the run as it is read again; a step that left it stays as opened
  const watched = useMemo(() => (opened === null ? null : stepAgentOf(title, run.steps.find((step) => step.name === opened.name && step.sessionId === opened.sessionId) ?? opened)), [opened, run, title]);
  const summary = run.steps.findLast((step) => step.summary !== null)?.summary ?? null;
  const files = filesOf(run);
  return (
    <article aria-label="Run output" className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <StatusBadge tone={style.tone} dot>{style.word}</StatusBadge>
        <RunDuration run={run} />
        <span>{costText(run.costUsd, run.costSource)}</span>
        <CostSourceBadge source={run.costSource} />
        {running && <span className="ml-auto"><StopRun runId={run.runId} stop={stop} /></span>}
      </div>
      {waiting && <GateControl runId={run.runId} resolveGate={resolveGate} />}
      {run.error !== null && <p role="alert" className="rounded-md bg-destructive/12 px-3 py-2 text-sm break-words text-destructive">{run.error}</p>}
      {run.reportMarkdown !== null ? (
        <div className="flex min-w-0 flex-col gap-2">
          <ChatMarkdown text={run.reportMarkdown} streaming={false} renderCard={renderNoCard} />
          {run.reportTruncated && <p className="text-xs text-muted-foreground">Showing the start of the report; open it below for the rest.</p>}
        </div>
      ) : summary !== null ? (
        <ChatMarkdown text={summary} streaming={false} renderCard={renderNoCard} />
      ) : running ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground"><RelayLoader label="Running" /> Working on it…</p>
      ) : run.endedAt === null ? (
        <p className="text-sm text-muted-foreground">Nothing kept yet.</p>
      ) : (
        <p className="text-sm text-muted-foreground">This run kept no report.</p>
      )}
      {files.length > 0 && <div className="flex min-w-0 flex-col gap-2">{files.map((path) => <FileCard key={path} shown={path} fileUrl={recordUrl} />)}</div>}
      <ol aria-label="Steps" className="-mx-2 flex min-w-0 flex-col gap-0.5">
        {run.steps.map((step) => (
          <li key={step.name} className="min-w-0">
            <StepRow step={step} onOpen={step.sessionId === null ? null : () => setOpened(step)} />
          </li>
        ))}
      </ol>
      <AgentTranscriptSlideOver projectId={projectId} agent={watched} onClose={() => setOpened(null)} />
    </article>
  );
}
