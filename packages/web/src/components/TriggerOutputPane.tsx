import { OwnerSurface } from './relay/OwnerSurface';
import { recordKindOf, recordUrlOf, type RenderedSurface, type RpcOutput, type RunId } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import { describeSurface } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { ConfirmModal } from '../ui/modal';
import { AgentTranscriptSlideOver, useNow } from './AgentTranscriptSlideOver';
import type { TurnArtifact } from './chat-exchanges';
import { ChatMarkdown } from './ChatMarkdown';
import { displaySubject } from './display-subject';
import { API_VALUE_LABEL, costText } from './efficiency/format';
import { RunFailure, GateControl, playbookGateInput, playbookStepMs, RUN_STYLE, StepRow, stepAgentOf, TRACK_STATE, useAsk, type ResolveGate } from './PlaybookRunCard';
import { OpenedRecord } from './records';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { Spacer, Text } from './relay/Layout';
import { ActionMenu } from './relay/Menu';
import { EmptyState, FlatGroup, FlatList, FlatListRow, StatusRow } from './relay/Panel';
import { StatusBadge, StatusDot, StatusIcon, type StatusTone } from './relay/Status';
import { DetailHeader } from './relay/Templates';
import { stepLabel } from './roadmap-card-model';
import { duration, elapsed, StepGlyph } from './SliceStepTrack';
import { S1StepTrack } from './StepTrack';
import { describeCron, utcText } from './trigger-schedule';
import { EVENT_LABEL, type Trigger } from './TriggerSheet';
import { RecordRow } from './TurnArtifactsCard';
import { ago } from './work-index';

type TriggerRun = RpcOutput<'triggers.runs'>['runs'][number];
type RunStep = TriggerRun['steps'][number];
type RecordArtifact = Extract<TurnArtifact, { readonly type: 'doc' | 'upload' | 'report' | 'design' | 'screenshot' }>;

/** How many of a trigger's runs one page of the history reads. */
const RUNS_SHOWN = 10;

/** The runs read so far, newest first: how many there are in all, and the cursor of the older ones. */
interface RunPages {
  readonly runs: readonly TriggerRun[];
  readonly total: number;
  readonly next: string | null;
}

/** A fresh newest page over what was read: its runs replace theirs, and the older pages stay while the two still meet. */
function withNewest(was: RunPages | null, page: RunPages): RunPages {
  const fresh = new Set(page.runs.map((run) => run.runId));
  if (was === null || !was.runs.some((run) => fresh.has(run.runId))) return page;
  const oldest = page.runs.at(-1)?.createdAt ?? 0;
  const older = was.runs.filter((run) => !fresh.has(run.runId) && run.createdAt <= oldest);
  return older.length === 0 ? page : { runs: [...page.runs, ...older], total: page.total, next: was.next };
}

const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const cooldownText = (ms: number): string => (ms === 0 ? 'No cooldown' : `Cooldown ${duration(ms)}`);
const renderNoCard = () => null;
const isLiveState = (state: TriggerRun['state'] | null): boolean => state === 'running' || state === 'awaiting_gate';

/** True while the trigger has a running or gate-parked run (disables starting another). */
const isTriggerLive = (trigger: Trigger, runs: readonly TriggerRun[] | null): boolean =>
  isLiveState(trigger.lastRunStatus) || (runs?.some((run) => isLiveState(run.state)) ?? false);

/** A trigger's last run as the tone its list row and header show; never run reads as planned. */
export const lastRunTone = (trigger: Trigger): StatusTone => (trigger.lastRunStatus === null ? 'planned' : RUN_STYLE[trigger.lastRunStatus].tone);

/** What fires a trigger, in words: its schedule or its event. */
export const firesText = (trigger: Trigger): string => (trigger.eventKind === null ? describeCron(trigger.cron ?? '') : EVENT_LABEL[trigger.eventKind]);

/** The unread cue: a small dot in the primary colour, named for assistive tech. */
export function UnreadDot() {
  return <StatusDot tone="primary" label="Unread" />;
}

/** Reset only the selected trigger's state, keeping the rail mounted. Each visit owns its RPC replies, even on A → B → A. */
function useTriggerState<T extends string | boolean | number | RunPages | RenderedSurface | null>(triggerId: Trigger['triggerId'], initial: T) {
  const [{ owner, value }, setState] = useState({ owner: { triggerId }, value: initial });
  if (owner.triggerId !== triggerId) setState({ owner: { triggerId }, value: initial });
  const update = useCallback((next: SetStateAction<T>) => {
    setState((current) => {
      if (current.owner !== owner) return current;
      const updated = typeof next === 'function' ? next(current.value) : next;
      return updated === current.value ? current : { owner, value: updated };
    });
  }, [owner]);
  return [value, update] as const;
}

/**
 * The trigger's newest runs, read on mount and again whenever its last run changes or ends (the `triggers` view says so),
 * or on `reload`. A failed read keeps the runs last shown beside its error; only the latest read's answer is kept.
 */
export function useTriggerRuns(projectId: string, trigger: Trigger) {
  const socket = useTransport();
  const { triggerId, lastRunId, lastRunStatus } = trigger;
  const [pages, setPages] = useTriggerState<RunPages | null>(triggerId, null);
  const [loadingMore, setLoadingMore] = useTriggerState<boolean>(triggerId, false);
  const [error, setError] = useTriggerState<RenderedSurface | null>(triggerId, null);
  const [asked, setAsked] = useTriggerState<number>(triggerId, 0);
  useEffect(() => {
    let current = true;
    setError(null);
    socket.call('triggers.runs', { triggerId, limit: RUNS_SHOWN }, projectId).then(
      (out) => current && setPages((was) => withNewest(was, out)),
      (failure: unknown) => current && setError(describeSurface(failure)),
    );
    return () => {
      current = false;
    };
  }, [socket, projectId, triggerId, lastRunId, lastRunStatus, asked, setPages, setError]);
  const reload = useCallback(() => setAsked((count) => count + 1), [setAsked]);
  const cursor = pages?.next ?? null;
  const loadMore = () => {
    if (cursor === null || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    socket.call('triggers.runs', { triggerId, limit: RUNS_SHOWN, cursor }, projectId).then(
      (out) => {
        setPages((was) => (was === null || was.next !== cursor ? was : { runs: [...was.runs, ...out.runs], total: out.total, next: out.next }));
        setLoadingMore(false);
      },
      (failure: unknown) => {
        setError(describeSurface(failure));
        setLoadingMore(false);
      },
    );
  };
  return { runs: pages?.runs ?? null, total: pages?.total ?? 0, more: cursor !== null, loadMore, loadingMore, error, reload };
}

/**
 * Marks the trigger read while its detail or run is shown and unread: once per run it last started, so a failed or
 * answered call is never repeated by a re-render; a failure offers a retry.
 */
export function useMarkRead(projectId: string, trigger: Trigger) {
  const socket = useTransport();
  const { triggerId, unread } = trigger;
  const marked = useRef<string | null>(null);
  const [error, setError] = useTriggerState<RenderedSurface | null>(triggerId, null);
  const key = `${triggerId}:${trigger.lastRunId ?? ''}`;
  const mark = useCallback(() => {
    marked.current = key;
    setError(null);
    socket.call('triggers.markRead', { triggerId }, projectId).catch((failure: unknown) => setError(describeSurface(failure)));
  }, [socket, projectId, triggerId, key, setError]);
  useEffect(() => {
    if (!unread) marked.current = null;
    else if (marked.current !== key) mark();
  }, [unread, key, mark]);
  return { error, retry: mark };
}

/** Run now and Delete (through `ConfirmModal`): what is busy, and why the last call failed. */
export function useTriggerActions(projectId: string, trigger: Trigger, history: TriggerHistoryState) {
  const socket = useTransport();
  const { triggerId } = trigger;
  const [busy, setBusy] = useTriggerState<'run' | 'remove' | null>(triggerId, null);
  const [confirming, setConfirming] = useTriggerState<boolean>(triggerId, false);
  const [error, setError] = useTriggerState<(RenderedSurface & { operation: 'remove' | 'run' }) | null>(triggerId, null);
  const live = isTriggerLive(trigger, history.runs);
  const call = (what: 'run' | 'remove', send: () => Promise<unknown>, done: () => void) => {
    if (busy !== null) return;
    setBusy(what);
    setError(null);
    send().then(
      () => {
        setBusy(null);
        done();
      },
      (failure: unknown) => {
        setBusy(null);
        setError({ ...describeSurface(failure), operation: what });
        if (what === 'remove') setConfirming(false);
      },
    );
  };
  const blocked = live || busy !== null;
  const runNow = () => call('run', () => socket.call('triggers.test', { triggerId }, projectId), history.reload);
  return {
    busy, blocked, confirming, error, live,
    retry: error?.operation === 'remove' ? () => setConfirming(true) : runNow,
    runNow,
    remove: () => call('remove', () => socket.call('triggers.remove', { triggerId }, projectId), () => setConfirming(false)),
    confirm: setConfirming,
  };
}

type TriggerActionsState = ReturnType<typeof useTriggerActions>;
type TriggerHistoryState = ReturnType<typeof useTriggerRuns>;
type TriggerReadState = ReturnType<typeof useMarkRead>;

const deleteMenuItems = (actions: TriggerActionsState) => [
  { id: 'delete', label: 'Delete', icon: 'trash-2' as const, destructive: true, disabled: actions.busy !== null, onSelect: () => actions.confirm(true) },
];

/** Confirms deleting a trigger before sending `triggers.remove`. */
export function TriggerDeleteModal({ title, actions }: { readonly title: string; readonly actions: TriggerActionsState }) {
  return (
    <ConfirmModal
      open={actions.confirming}
      title={`Delete “${title}”?`}
      message="It stops firing and its run history leaves this list. Reports it saved stay in Files."
      action={actions.busy === 'remove' ? 'Deleting…' : 'Delete'}
      onConfirm={actions.remove}
      onCancel={() => actions.confirm(false)}
    />
  );
}

interface TriggerDetailHeaderProps {
  readonly trigger: Trigger;
  readonly title: string;
  readonly workflowTitle: string;
  readonly actions: TriggerActionsState;
  readonly live: boolean;
  readonly embedded?: boolean | undefined;
  readonly onEdit: () => void;
}

/** Shared Level 2 header: status, workflow glyph, schedule/event & cooldown, plus desktop actions. */
export function TriggerDetailHeader({ trigger, title, workflowTitle, actions, live, embedded, onEdit }: TriggerDetailHeaderProps) {
  return (
    <DetailHeader
      className={embedded ? 'p-0 md:p-0' : undefined}
      title={title}
      badges={(
        <>
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <StatusIcon tone={trigger.enabled ? 'completed' : 'archived'} size={14} />
            {trigger.enabled ? 'Active' : 'Paused'}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <StepGlyph name={trigger.workflowSlug} />
            {workflowTitle}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <Icon name={trigger.eventKind === null ? 'clock' : 'zap'} size={14} />
            <span>
              {firesText(trigger)}
              {trigger.cron !== null ? <> · <code className="font-mono text-foreground">{trigger.cron}</code></> : null}
            </span>
          </span>
          <span>{cooldownText(trigger.cooldownMs)}</span>
        </>
      )}
      actions={(
        <>
          <ActionMenu label="Trigger actions" variant="ghost" size="sm" className="flex-none!" items={deleteMenuItems(actions)} />
          <Button size="sm" variant="outline" icon="pen-line" onClick={onEdit}>Edit</Button>
          <Button size="sm" variant="outline" icon="play" disabled={actions.blocked} title={live ? 'A run is in progress' : undefined} onClick={actions.runNow}>
            {actions.busy === 'run' ? 'Starting…' : 'Run now'}
          </Button>
        </>
      )}
    />
  );
}

/** Sticky Level 2 mobile footer: `⋯` (Delete), `Edit`, and growing `Run now`. */
export function TriggerMobileFooter({ actions, live, onEdit }: { readonly actions: TriggerActionsState; readonly live: boolean; readonly onEdit: () => void }) {
  return (
    <div className="flex w-full items-center gap-2">
      <ActionMenu label="Trigger actions" variant="outline" size="md" className="flex-none!" items={deleteMenuItems(actions)} />
      <Spacer />
      <Button size="md" variant="outline" icon="pen-line" onClick={onEdit}>Edit</Button>
      <Button size="md" variant="primary" icon="play" className="flex-1" disabled={actions.blocked} title={live ? 'A run is in progress' : undefined} onClick={actions.runNow}>
        {actions.busy === 'run' ? 'Starting…' : 'Run now'}
      </Button>
    </div>
  );
}

interface TriggerOutputPaneProps {
  readonly trigger: Trigger;
  readonly actions: TriggerActionsState;
  readonly read: TriggerReadState;
  readonly history: TriggerHistoryState;
  readonly onOpenRun: (runId: RunId) => void;
}

/** Level 2 body: objective, one Last run · Next run line, and the full-height Run history FlatList (no stacked output below). */
export function TriggerOutputPane({ trigger, actions, read, history, onOpenRun }: TriggerOutputPaneProps) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-2 px-4 md:px-0">
        {actions.error && <OwnerSurface variant="inline" surface={actions.error} actionsDisabled={actions.blocked} onRetry={actions.retry} />}
        {read.error && <OwnerSurface variant="inline" surface={read.error} onRetry={read.retry} />}
        <Text muted>{trigger.objective}</Text>
        <div className="flex flex-wrap gap-x-6 gap-y-1 text-[13px] leading-[18px] tabular-nums">
          <span><span className="mr-1.5 text-muted-foreground">Last run</span>{trigger.lastFiredAt === null ? 'Never' : ago(trigger.lastFiredAt)}</span>
          <span><span className="mr-1.5 text-muted-foreground">Next run</span>{trigger.nextFireAt === null ? '—' : utcText(trigger.nextFireAt)}</span>
        </div>
      </div>
      <RunHistory history={history} onOpenRun={onOpenRun} />
    </div>
  );
}

function RunHistorySkeleton() {
  return (
    <div role="status" aria-label="Reading its runs" aria-busy="true" className="flex flex-col">
      <FlatGroup label="Run history">
        <FlatList>
          {[0, 1, 2].map((index) => (
            <FlatListRow key={index}>
              <div className="flex min-h-11 items-center gap-3 px-4 py-2 md:min-h-9 md:px-3">
                <Skeleton className="size-4 shrink-0 rounded-full" />
                <Skeleton className="h-3.5 w-24" />
                <Skeleton className="h-3 flex-1" />
                <Skeleton className="h-3 w-16" />
              </div>
            </FlatListRow>
          ))}
        </FlatList>
      </FlatGroup>
    </div>
  );
}

function RunHistory({ history, onOpenRun }: { readonly history: TriggerHistoryState; readonly onOpenRun: (runId: RunId) => void }) {
  const { runs, error, reload } = history;
  const failed = error !== null && (
    <div className="px-4 md:px-0">
      <OwnerSurface variant="inline" surface={error} onRetry={reload} />
    </div>
  );
  if (runs === null) return <>{failed || <RunHistorySkeleton />}</>;
  if (runs.length === 0) {
    return (
      <>
        {failed}
        <div className="px-4 md:px-0">
          <EmptyState size="panel" icon="zap" description="No runs yet. Run it now, or wait for it to fire." />
        </div>
      </>
    );
  }
  return (
    <>
      {failed}
      <FlatGroup label="Run history" count={history.total} className="pb-4">
        <FlatList aria-label="Run history">
          {runs.map((run) => <RunRow key={run.runId} run={run} onOpen={() => onOpenRun(run.runId)} />)}
        </FlatList>
        {history.more && (
          <Button size="sm" variant="ghost" className="self-start" loading={history.loadingMore} onClick={history.loadMore}>
            Load more ({runs.length} of {history.total})
          </Button>
        )}
      </FlatGroup>
    </>
  );
}

const RUN_FALLBACK_STEP: Readonly<Partial<Record<TriggerRun['state'], { readonly status: RunStep['status']; readonly prefix: string; readonly fallback: string }>>> = {
  running: { status: 'running', prefix: 'Running', fallback: 'Working on it…' },
  awaiting_gate: { status: 'waiting', prefix: 'Waiting at', fallback: 'Waiting for approval' },
  failed: { status: 'failed', prefix: 'Failed at', fallback: 'Failed' },
};

function runStatePreview(run: TriggerRun): string {
  if (run.state === 'stopped') return 'Stopped';
  const entry = RUN_FALLBACK_STEP[run.state];
  if (entry === undefined) return 'No report kept';
  const match = run.steps.find((step) => step.status === entry.status);
  return match === undefined ? entry.fallback : `${entry.prefix} ${stepLabel(match.name)}`;
}

/** One-line preview for a run row: report opening sentence, last step summary or run state. */
function runPreview(run: TriggerRun): string {
  if (run.state === 'failed') return runStatePreview(run);
  if (run.reportMarkdown !== null && run.reportMarkdown.trim() !== '') return displaySubject(run.reportMarkdown, '', 120);
  const summary = run.steps.findLast((step) => step.status !== 'failed' && step.summary !== null && step.summary.trim() !== '')?.summary;
  if (summary !== null && summary !== undefined) return displaySubject(summary, '', 120);
  return runStatePreview(run);
}

/** How long a run took, or has taken so far while it runs. */
function RunDuration({ run }: { readonly run: TriggerRun }) {
  const now = useNow(run.endedAt === null);
  return <span className="tabular-nums">{elapsed(run.durationMs ?? (run.endedAt ?? now) - run.createdAt)}</span>;
}

function RunRow({ run, onOpen }: { readonly run: TriggerRun; readonly onOpen: () => void }) {
  const style = RUN_STYLE[run.state];
  const live = isLiveState(run.state);
  return (
    <FlatListRow>
      <StatusRow
        tone={style.tone}
        title={(
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <span className={cn('truncate', run.unread && 'font-semibold')}>{when(run.createdAt)}</span>
            {run.unread ? <UnreadDot /> : null}
          </span>
        )}
        meta={runPreview(run)}
        cue={<><RunDuration run={run} /> · {API_VALUE_LABEL} · {costText(run.costUsd, run.costSource)}</>}
        badge={live ? <StatusBadge tone={style.tone} icon={false}>{style.word}</StatusBadge> : undefined}
        actions={<Icon name="chevron-right" className="col-start-3 row-span-2 row-start-1 shrink-0 text-muted-foreground" />}
        onClick={onOpen}
      />
    </FlatListRow>
  );
}

/** What a run kept to open: its report first, then each step's artifacts, each path once. */
function savedArtifactsOf(run: TriggerRun): RecordArtifact[] {
  const seen = new Set<string>();
  const out: RecordArtifact[] = [];
  const add = (artifact: RecordArtifact) => {
    if (seen.has(artifact.path)) return;
    seen.add(artifact.path);
    out.push(artifact);
  };
  if (run.reportPath !== null) {
    const basename = run.reportPath.split('/').at(-1) ?? run.reportPath;
    const type = recordKindOf(run.reportPath) ?? 'report';
    const title = run.reportMarkdown !== null ? displaySubject(run.reportMarkdown, basename) : basename;
    add({ type, title, path: run.reportPath });
  }
  for (const step of run.steps) {
    for (const artifact of step.artifacts) add(artifact);
  }
  return out;
}

/**
 * Asks for the run's output again whenever the live `workRail` view shows the open run's steps moved (a step started,
 * ended or was sent back), which `triggers.runs` alone, read on a run's start and end, never says. Renders nothing.
 */
function RunSync({ projectId, runId, onChanged }: { readonly projectId: string; readonly runId: RunId; readonly onChanged: () => void }) {
  const rail = useLastReady(useView({ name: 'workRail', projectId }));
  const playbook = rail?.playbooks.find((each) => each.runId === runId);
  const seen = useRef<string | null>(null);
  const signature = playbook === undefined ? null : JSON.stringify([playbook.state, playbook.steps.map((step) => [step.name, step.status, step.sessionId, step.endedAt])]);
  useEffect(() => {
    if (signature !== null && seen.current !== null && seen.current !== signature) onChanged();
    if (signature !== null) seen.current = signature;
  }, [signature, onChanged]);
  return null;
}

function stepDurationText(step: RunStep, now: number): string | undefined {
  if (step.status === 'waiting') return 'Waiting';
  if (step.status === 'pending') return 'Pending';
  const ms = playbookStepMs(step, now);
  return ms === null ? undefined : elapsed(ms);
}

function RunTrack({ steps, ticking }: { readonly steps: readonly RunStep[]; readonly ticking: boolean }) {
  const now = useNow(ticking);
  if (steps.length <= 1) return null;
  return (
    <S1StepTrack
      steps={steps.map((step) => {
        const label = stepLabel(step.name);
        const state = TRACK_STATE[step.status];
        const dur = stepDurationText(step, now);
        return dur === undefined ? { label, state } : { label, state, duration: dur };
      })}
    />
  );
}

function RunDetailSkeleton() {
  return (
    <div role="status" aria-label="Loading run" aria-busy="true" className="flex flex-col gap-3.5 px-4 py-4 md:px-6">
      <Skeleton className="h-3 w-48" />
      <Skeleton className="h-5 w-32" />
      <Skeleton className="h-3 w-56" />
      <div className="flex justify-between pt-2">
        <Skeleton className="size-4 rounded-full" />
        <Skeleton className="size-4 rounded-full" />
        <Skeleton className="size-4 rounded-full" />
      </div>
      <Skeleton className="h-3 w-11/12" />
      <Skeleton className="h-3 w-4/5" />
      <Skeleton className="h-3 w-2/3" />
    </div>
  );
}

function RunFallback({ history }: { readonly history: TriggerHistoryState }) {
  if (history.runs !== null) {
    return <EmptyState icon="circle-alert" title="This run isn't among the latest runs" description="Go back to see this trigger's recent runs." />;
  }
  if (history.error === null) return <RunDetailSkeleton />;
  return (
    <div className="px-4 py-4 md:px-6">
      <OwnerSurface variant="inline" surface={history.error} onRetry={history.reload} />
    </div>
  );
}

interface TriggerRunHeaderProps {
  readonly run: TriggerRun;
  readonly triggerTitle: string;
  readonly phone: boolean;
  readonly stopBusy: boolean;
  readonly onStop: () => void;
  readonly onBack: () => void;
}

/** Level 3 header: desktop back link (`← <Trigger>`), run timestamp, status/duration/cost meta, and Stop when running. */
function TriggerRunHeader({ run, triggerTitle, phone, stopBusy, onStop, onBack }: TriggerRunHeaderProps) {
  const style = RUN_STYLE[run.state];
  const running = run.state === 'running';
  return (
    <DetailHeader
      back={phone ? undefined : { label: triggerTitle, onBack }}
      title={<span className="tabular-nums">{when(run.createdAt)}</span>}
      badges={(
        <>
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <StatusIcon tone={style.tone} size={14} />
            {style.word}
          </span>
          <RunDuration run={run} />
          <span>{API_VALUE_LABEL} · {costText(run.costUsd, run.costSource)}</span>
        </>
      )}
      actions={running ? (
        <Button size="sm" variant="ghost" icon="square" disabled={stopBusy} className="text-destructive" onClick={onStop}>
          {stopBusy ? 'Stopping…' : 'Stop'}
        </Button>
      ) : undefined}
    />
  );
}

function RunReport({ run }: { readonly run: TriggerRun }) {
  const summary = run.steps.findLast((step) => step.status !== 'failed' && step.summary !== null)?.summary ?? null;
  if (run.reportMarkdown !== null) {
    return (
      <div className="flex min-w-0 flex-col gap-2">
        <ChatMarkdown text={run.reportMarkdown} streaming={false} renderCard={renderNoCard} />
        {run.reportTruncated && <Text variant="small" muted>Showing the start of the report; open it below for the rest.</Text>}
      </div>
    );
  }
  if (summary !== null) return <ChatMarkdown text={summary} streaming={false} renderCard={renderNoCard} />;
  if (run.state === 'running') {
    return (
      <div role="status" aria-busy="true" className="flex flex-col gap-2">
        <Skeleton className="h-3 w-11/12" />
        <Skeleton className="h-3 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
        <span className="text-xs text-muted-foreground">The report appears when this run finishes.</span>
      </div>
    );
  }
  return <Text variant="small" muted>{run.endedAt === null ? 'Nothing kept yet.' : 'This run kept no report.'}</Text>;
}

function RunSavedFiles({ files, recordUrl, recordError, onOpen }: {
  readonly files: readonly RecordArtifact[];
  readonly recordUrl: (path: string) => string;
  readonly recordError: RenderedSurface | null;
  readonly onOpen: (path: string) => void;
}) {
  if (files.length === 0) return null;
  return (
    <FlatGroup label="Saved" count={files.length}>
      <FlatList aria-label="Saved artifacts">
        {files.map((artifact) => (
          <FlatListRow key={artifact.path} className="px-1 md:px-0">
            <RecordRow artifact={artifact} recordUrl={recordUrl} openRecord={onOpen} />
          </FlatListRow>
        ))}
      </FlatList>
      {recordError !== null && <OwnerSurface variant="inline" surface={recordError} />}
    </FlatGroup>
  );
}

interface RunShellParts {
  readonly header: React.ReactNode;
  readonly footer: React.ReactNode;
  readonly body: React.ReactNode;
}

type RenderRunShell = (parts: RunShellParts) => React.ReactNode;

function withRunShell(renderShell: RenderRunShell | undefined, parts: RunShellParts): React.ReactNode {
  if (renderShell) return renderShell(parts);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {parts.header}
      {parts.body}
    </div>
  );
}

function RunStepsList({ steps, onOpen }: { readonly steps: readonly RunStep[]; readonly onOpen: (step: RunStep) => void }) {
  if (steps.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 px-4 md:px-0">
      <div className="flex items-center gap-2">
        <span className="relay-overline text-muted-foreground">Steps</span>
        <span className="text-xs font-medium tabular-nums text-muted-foreground">{steps.length}</span>
      </div>
      <ol aria-label="Steps" className="-mx-2 m-0 flex min-w-0 list-none flex-col gap-0.5 p-0">
        {steps.map((step) => (
          <li key={step.name} className="min-w-0">
            <StepRow step={step} quiet={steps.length > 1} onOpen={step.sessionId === null ? null : () => onOpen(step)} />
          </li>
        ))}
      </ol>
    </div>
  );
}

function RunDetailContent({ actions, projectId, triggerTitle, run, phone, reload, onBack, renderShell }: {
  readonly projectId: string;
  readonly triggerTitle: string;
  readonly run: TriggerRun;
  readonly actions: TriggerActionsState;
  readonly phone: boolean;
  readonly reload: () => void;
  readonly onBack: () => void;
  readonly renderShell?: RenderRunShell | undefined;
}) {
  const socket = useTransport();
  const stopAsk = useAsk();
  const [openedStep, setOpenedStep] = useState<RunStep | null>(null);
  const [openedRecord, setOpenedRecord] = useState<string | null>(null);
  const [recordError, setRecordError] = useState<RenderedSurface | null>(null);
  const recordUrl = useCallback((path: string) => recordUrlOf(projectId, path), [projectId]);
  const resolveGate = useCallback<ResolveGate>(
    (id, approve, note, revise) => socket.call('pipeline.resolve', playbookGateInput(id, approve, note, revise), projectId).then((out) => (reload(), out)),
    [socket, projectId, reload],
  );
  const watched = useMemo(
    () => (openedStep === null ? null : stepAgentOf(triggerTitle, run.steps.find((step) => step.name === openedStep.name && step.sessionId === openedStep.sessionId) ?? openedStep)),
    [openedStep, run, triggerTitle],
  );
  const onStop = () => stopAsk.ask(() => socket.call('pipeline.stop', { target: 'run', runId: run.runId }, projectId).then((out) => (reload(), out)));
  const running = run.state === 'running';
  const header = <TriggerRunHeader run={run} triggerTitle={triggerTitle} phone={phone} stopBusy={stopAsk.busy} onStop={onStop} onBack={onBack} />;
  const footer = running && phone ? (
    <Button size="md" variant="ghost" icon="square" disabled={stopAsk.busy} className="flex-1 text-destructive" onClick={onStop}>
      {stopAsk.busy ? 'Stopping…' : 'Stop'}
    </Button>
  ) : null;
  const body = (
    <article aria-label="Run output" className="flex min-w-0 flex-1 flex-col gap-5 overflow-x-hidden overflow-y-auto pt-1 pb-6 md:px-6">
      {run.endedAt === null && <RunSync key={`sync-${run.runId}`} projectId={projectId} runId={run.runId} onChanged={reload} />}
      <div className="flex min-w-0 flex-col gap-5 px-4 md:px-0">
        {stopAsk.error !== null && <OwnerSurface variant="inline" surface={stopAsk.error.surface} onRetry={stopAsk.error.retry} />}
        <RunTrack steps={run.steps} ticking={running} />
        {run.state === 'awaiting_gate' && (
          <GateControl runId={run.runId} steps={run.steps} resolveGate={resolveGate} />
        )}
        {run.state === 'failed' && <RunFailure scheduled run={run} title={triggerTitle} projectId={projectId}
          disabled={actions.blocked} onRunAgain={actions.runNow} />}
        {actions.error && <OwnerSurface variant="inline" surface={actions.error} actionsDisabled={actions.blocked} onRetry={actions.retry} />}
        <RunReport run={run} />
      </div>
      <RunSavedFiles files={savedArtifactsOf(run)} recordUrl={recordUrl} recordError={recordError} onOpen={(path) => { setRecordError(null); setOpenedRecord(path); }} />
      <RunStepsList steps={run.steps} onOpen={setOpenedStep} />
      {openedRecord !== null && <OpenedRecord record={{ path: openedRecord, url: recordUrl(openedRecord) }} onClose={() => setOpenedRecord(null)} onFail={setRecordError} />}
      <AgentTranscriptSlideOver projectId={projectId} agent={watched} onClose={() => setOpenedStep(null)} />
    </article>
  );
  return withRunShell(renderShell, { header, footer, body });
}

interface TriggerRunDetailProps {
  readonly actions: TriggerActionsState;
  readonly projectId: string;
  readonly triggerTitle: string;
  readonly runId: string;
  readonly history: TriggerHistoryState;
  readonly phone: boolean;
  readonly onBack: () => void;
  /** Desktop renders `TriggerRunHeader` inline; mobile passes it to `DrillPage`'s `header` slot and Stop to `footer`. */
  readonly renderShell?: RenderRunShell | undefined;
}

/**
 * Level 3 run detail: header, full-width `S1StepTrack` when multi-step, approval and failure cards, report `ChatMarkdown`,
 * 2-line `RecordRow` saved files opening `OpenedRecord`, and `StepRow` transcripts.
 */
export function TriggerRunDetail({ actions, projectId, triggerTitle, runId, history, phone, onBack, renderShell }: TriggerRunDetailProps) {
  const run = history.runs?.find((each) => each.runId === runId);
  if (run === undefined) {
    const header = phone ? null : <DetailHeader back={{ label: triggerTitle, onBack }} title="Run output" />;
    return withRunShell(renderShell, { header, footer: null, body: <RunFallback history={history} /> });
  }
  return <RunDetailContent actions={actions} projectId={projectId} triggerTitle={triggerTitle} run={run} phone={phone} reload={history.reload} onBack={onBack} renderShell={renderShell} />;
}
